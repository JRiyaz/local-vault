/* Local Vault core. No network calls and no plaintext password persistence. */
(() => {
  'use strict';

  const STORAGE_KEY = 'localVaultEncrypted';
  const FORMAT_VERSION = 1;
  const KDF_ITERATIONS = 310000;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  // Every write uses a fresh IV, so it also identifies the snapshot a view opened.
  const vaultRevisions = new WeakMap();
  const withVaultWrite = (write) => navigator.locks.request('local-vault-envelope', write);

  function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
    }
    return btoa(binary);
  }

  function fromBase64(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function randomBytes(length) {
    return crypto.getRandomValues(new Uint8Array(length));
  }

  function createId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return [...randomBytes(16)].map((n) => n.toString(16).padStart(2, '0')).join('');
  }

  function normalizeSite(input) {
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('Enter a domain, hostname, or IP address with an optional port.');

    const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error('Enter a valid domain or IP address, such as example.com or 192.168.1.20:8080.');
    }
    if (!parsed.hostname || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Use a website, hostname, or IP address.');
    }
    if (parsed.username || parsed.password) throw new Error('Do not include credentials in the site field.');
    return parsed.host.toLowerCase();
  }

  async function deriveKey(password, saltBase64, iterations = KDF_ITERATIONS) {
    const material = await crypto.subtle.importKey(
      'raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: fromBase64(saltBase64), iterations, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptPayload(password, payload, saltBase64 = toBase64(randomBytes(16)), verifiedKey = null) {
    const iv = randomBytes(12);
    const key = verifiedKey || await deriveKey(password, saltBase64);
    const plaintext = encoder.encode(JSON.stringify(payload));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    return {
      formatVersion: FORMAT_VERSION,
      kdf: 'PBKDF2-SHA-256',
      iterations: KDF_ITERATIONS,
      cipher: 'AES-256-GCM',
      salt: saltBase64,
      iv: toBase64(iv),
      ciphertext: toBase64(new Uint8Array(cipher)),
      updatedAt: new Date().toISOString()
    };
  }

  async function openEnvelope(password, envelope) {
    if (!envelope || envelope.formatVersion !== FORMAT_VERSION || !envelope.salt || !envelope.iv || !envelope.ciphertext) {
      throw new Error('The vault file is not a supported format.');
    }
    try {
      const key = await deriveKey(password, envelope.salt, envelope.iterations || KDF_ITERATIONS);
      const bytes = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(envelope.iv) },
        key,
        fromBase64(envelope.ciphertext)
      );
      const payload = JSON.parse(decoder.decode(bytes));
      if (!payload || payload.version !== FORMAT_VERSION || !Array.isArray(payload.credentials)) {
        throw new Error('Invalid vault payload.');
      }
      return { payload, key };
    } catch {
      throw new Error('Unable to unlock the vault. Check your master password or verify that the vault data is intact.');
    }
  }

  async function decryptEnvelope(password, envelope) {
    return (await openEnvelope(password, envelope)).payload;
  }

  async function getEnvelope() {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    return result[STORAGE_KEY] || null;
  }

  async function setEnvelope(envelope) {
    await chrome.storage.local.set({ [STORAGE_KEY]: envelope });
  }

  async function restrictStorageAccess() {
    try {
      if (chrome.storage.local.setAccessLevel) {
        await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      }
    } catch {
      // Older browsers may not implement setAccessLevel. No content scripts are used.
    }
  }

  async function hasVault() {
    return Boolean(await getEnvelope());
  }

  async function createVault(password) {
    return withVaultWrite(() => createVaultLocked(password));
  }

  async function createVaultLocked(password) {
    const existing = await getEnvelope();
    if (existing) throw new Error('A vault already exists. Unlock it instead of creating another one.');
    validateMasterPassword(password);

    // Upgrade credentials left by the original Local Vault starter, which stored
    // one plaintext {username, password} object per host. Only migrate matching
    // record-shaped values; ignore every unrelated storage key.
    const allItems = await chrome.storage.local.get(null);
    const legacyEntries = Object.entries(allItems).filter(([key, value]) =>
      key !== STORAGE_KEY && value && typeof value === 'object' &&
      typeof value.username === 'string' && typeof value.password === 'string'
    );
    const credentials = [];
    const migratedKeys = [];
    for (const [site, value] of legacyEntries) {
      try {
        credentials.push(makeCredential({
          site,
          title: site,
          username: value.username,
          password: value.password
        }));
        migratedKeys.push(site);
      } catch {
        // Skip malformed legacy keys rather than blocking vault creation.
      }
    }

    const payload = { version: FORMAT_VERSION, credentials, createdAt: new Date().toISOString() };
    const envelope = await encryptPayload(password, payload);
    await setEnvelope(envelope);
    vaultRevisions.set(payload, envelope.iv);
    // Remove plaintext entries only after the encrypted copy has been committed.
    if (migratedKeys.length) await chrome.storage.local.remove(migratedKeys);
    return payload;
  }

  async function unlockVault(password) {
    const envelope = await getEnvelope();
    if (!envelope) throw new Error('No vault exists yet. Open Manage Vault to create one.');
    const payload = await decryptEnvelope(password, envelope);
    vaultRevisions.set(payload, envelope.iv);
    return payload;
  }

  async function getCurrentEnvelope(revision) {
    const envelope = await getEnvelope();
    if (!envelope || !revision || revision !== envelope.iv) {
      const error = new Error('The vault changed. Reload or reopen Local Vault, unlock it again, and retry.');
      error.code = 'vault-changed';
      throw error;
    }
    return envelope;
  }

  async function saveVault(password, payload, credentials = payload.credentials) {
    const revision = vaultRevisions.get(payload);
    return withVaultWrite(async () => {
      const envelope = await getCurrentEnvelope(revision);
      const { key } = await openEnvelope(password, envelope);
      // Preserve the upgrade path for older KDF settings without deriving the same key twice.
      const reusableKey = (envelope.iterations || KDF_ITERATIONS) === KDF_ITERATIONS ? key : null;
      const next = await encryptPayload(password, { ...payload, credentials }, envelope.salt, reusableKey);
      await setEnvelope(next);
      payload.credentials = credentials;
      vaultRevisions.set(payload, next.iv);
    });
  }

  async function changeMasterPassword(oldPassword, newPassword, payload) {
    const revision = vaultRevisions.get(payload);
    return withVaultWrite(async () => {
      const envelope = await getCurrentEnvelope(revision);
      await decryptEnvelope(oldPassword, envelope);
      validateMasterPassword(newPassword);
      const next = await encryptPayload(newPassword, payload);
      await setEnvelope(next);
      vaultRevisions.set(payload, next.iv);
    });
  }

  function validateMasterPassword(password) {
    if (typeof password !== 'string' || password.length < 4) {
      throw new Error('Use a master password with at least 4 characters.');
    }
    if (password.length > 1024) throw new Error('The master password is too long.');
  }

  function makeCredential(fields) {
    const now = new Date().toISOString();
    return {
      id: fields.id || createId(),
      title: String(fields.title || '').trim(),
      site: normalizeSite(fields.site),
      username: String(fields.username ?? ''),
      password: String(fields.password ?? ''),
      notes: String(fields.notes ?? ''),
      // authType remains for backwards-compatible imports, but normal website autofill
      // and Basic Auth eligibility are independent of this legacy label.
      authType: fields.authType === 'basic' ? 'basic' : 'form',
      autoBasicAuth: fields.autoBasicAuth === true,
      createdAt: fields.createdAt || now,
      updatedAt: now
    };
  }

  function mergeCredentials(currentCredentials, incomingCredentials) {
    if (!Array.isArray(currentCredentials) || !Array.isArray(incomingCredentials)) {
      throw new Error('The browser vault or encrypted file has an invalid credential list.');
    }
    const merged = [...currentCredentials];
    const keyFor = (entry) => {
      const site = normalizeSite(entry.site).toLowerCase();
      const username = String(entry.username ?? '').trim().toLowerCase();
      return `${site}\u0000${username}`;
    };
    const keys = new Set(merged.map(keyFor));
    let added = 0;
    let conflicts = 0;
    for (const entry of incomingCredentials) {
      const key = keyFor(entry);
      if (keys.has(key)) {
        conflicts++;
        continue; // The current browser credential wins for a matching site + username.
      }
      merged.push(makeCredential(entry));
      keys.add(key);
      added++;
    }
    return { credentials: merged, added, conflicts, incomingCount: incomingCredentials.length };
  }

  function csvEscape(value) {
    const text = String(value ?? '');
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function exportCsv(credentials) {
    const headers = ['title', 'site', 'username', 'password', 'notes', 'authType', 'autoBasicAuth', 'createdAt', 'updatedAt'];
    const rows = credentials.map((credential) => headers.map((key) => csvEscape(credential[key])).join(','));
    return '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
  }

  function parseCsv(text) {
    const input = String(text ?? '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < input.length; i++) {
      const char = input[i];
      if (quoted) {
        if (char === '"' && input[i + 1] === '"') {
          field += '"';
          i++;
        } else if (char === '"') {
          quoted = false;
        } else {
          field += char;
        }
      } else if (char === '"' && field.length === 0) {
        quoted = true;
      } else if (char === ',') {
        row.push(field);
        field = '';
      } else if (char === '\n') {
        row.push(field.replace(/\r$/, ''));
        if (row.some((cell) => cell.trim() !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += char;
      }
    }
    if (quoted) throw new Error('The CSV contains an unclosed quoted field.');
    if (field.length || row.length) {
      row.push(field.replace(/\r$/, ''));
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
    }
    if (rows.length < 2) throw new Error('The CSV needs a header row and at least one credential row.');

    const normalizeHeader = (header) => header.toLowerCase().replace(/[\s_-]/g, '');
    const headers = rows[0].map(normalizeHeader);
    const findIndex = (names) => headers.findIndex((header) => names.includes(header));
    const siteIndex = findIndex(['site', 'domain', 'url', 'origin', 'website', 'hostname', 'host', 'loginuri', 'loginurl']);
    const usernameIndex = findIndex(['username', 'user', 'login', 'email', 'loginusername']);
    const passwordIndex = findIndex(['password', 'pass', 'loginpassword']);
    const titleIndex = findIndex(['title', 'name', 'label']);
    const notesIndex = findIndex(['notes', 'note', 'comments', 'comment']);
    const authTypeIndex = findIndex(['authtype', 'logintype', 'type']);
    const autoBasicIndex = findIndex(['autobasicauth', 'automaticbasicauth', 'answerbasicauth']);
    if (siteIndex < 0 || usernameIndex < 0 || passwordIndex < 0) {
      throw new Error('CSV headers must include a site/domain/URL, username, and password column.');
    }

    const credentials = [];
    const errors = [];
    rows.slice(1).forEach((values, index) => {
      const cell = (position) => position >= 0 ? String(values[position] ?? '') : '';
      const site = cell(siteIndex).trim();
      const password = cell(passwordIndex);
      if (!site || !password) {
        errors.push(`Row ${index + 2}: site and password are required.`);
        return;
      }
      try {
        credentials.push(makeCredential({
          site,
          username: cell(usernameIndex),
          password,
          title: cell(titleIndex),
          notes: cell(notesIndex),
          authType: cell(authTypeIndex).toLowerCase().includes('basic') ? 'basic' : 'form',
          autoBasicAuth: ['true', '1', 'yes', 'on'].includes(cell(autoBasicIndex).trim().toLowerCase())
        }));
      } catch (error) {
        errors.push(`Row ${index + 2}: ${error.message}`);
      }
    });
    return { credentials, errors, totalRows: rows.length - 1 };
  }

  function generatePassword(length = 22) {
    const size = Math.max(12, Math.min(128, Number(length) || 22));
    const groups = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!@#$%^&*()-_=+[]{}'];
    const alphabet = groups.join('');
    const output = groups.map((group) => group[randomIndex(group.length)]);
    while (output.length < size) output.push(alphabet[randomIndex(alphabet.length)]);
    for (let i = output.length - 1; i > 0; i--) {
      const j = randomIndex(i + 1);
      [output[i], output[j]] = [output[j], output[i]];
    }
    return output.join('');
  }

  function randomIndex(limit) {
    const range = 256 - (256 % limit);
    const byte = new Uint8Array(1);
    do { crypto.getRandomValues(byte); } while (byte[0] >= range);
    return byte[0] % limit;
  }

  const api = {
    STORAGE_KEY, normalizeSite, hasVault, createVault, unlockVault, saveVault, getEnvelope, decryptEnvelope,
    changeMasterPassword, validateMasterPassword, makeCredential, mergeCredentials, exportCsv,
    parseCsv, generatePassword, restrictStorageAccess, createId
  };
  // Options pages use window.VaultCore; the MV3 service worker imports this file and
  // accesses the same API through globalThis.VaultCore.
  if (typeof window !== 'undefined') window.VaultCore = api;
  if (typeof globalThis !== 'undefined') globalThis.VaultCore = api;
})();
