/* Local Vault background worker. The content script receives matching credential metadata first;
   only a clicked credential is returned to that isolated context, scoped to the exact origin. */
'use strict';

// Reuse the same authenticated vault decryption code used by the extension manager.
if (typeof importScripts === 'function') importScripts('vault-core.js');

const SESSION_KEY = 'localVaultUnlockedSession';
const SESSION_ACTIVITY_KEY = 'localVaultSessionActivityAt';
const CAPTURES_KEY = 'localVaultPendingCaptures';
const SELECTED_CAPTURE_KEY = 'localVaultSelectedCapture';
const FRAME_ROUTES_KEY = 'localVaultFrameRoutes';
const BASIC_ONESHOT_KEY = 'localVaultBasicAuthOneShot';
const FRAME_ROUTE_TTL_MS = 2 * 60 * 1000;
const IDLE_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const SESSION_TOUCH_INTERVAL_MS = 10 * 1000;
const CAPTURE_TTL_MS = 5 * 60 * 1000;
const authAttempts = new Map();
let sessionOperations = Promise.resolve();

async function initializeSessionStorage() {
  try {
    if (chrome.storage.session?.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
  } catch (error) {
    console.warn('Local Vault could not restrict session storage access:', error);
  }
}

function isExtensionPage(sender) {
  return Boolean(sender?.url && sender.url.startsWith(chrome.runtime.getURL('')));
}

function parseWebUrl(value) {
  try {
    const url = new URL(value || '');
    return ['http:', 'https:'].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

function withSessionStorage(operation) {
  const result = sessionOperations.then(operation);
  sessionOperations = result.then(() => undefined, () => undefined);
  return result;
}

async function clearStoredSession() {
  if (chrome.storage.session) await chrome.storage.session.remove([SESSION_KEY, SESSION_ACTIVITY_KEY, BASIC_ONESHOT_KEY]);
}

function clearSession() {
  return withSessionStorage(clearStoredSession);
}

function toSessionCredentials(credentials) {
  return (Array.isArray(credentials) ? credentials : [])
    .filter((item) => item && typeof item.site === 'string' && typeof item.password === 'string')
    .map((item) => ({
      id: String(item.id || ''),
      site: String(item.site || '').toLowerCase(),
      title: String(item.title || ''),
      username: String(item.username || ''),
      password: String(item.password || ''),
      notes: String(item.notes || ''),
      authType: item.authType === 'basic' ? 'basic' : 'form',
      autoBasicAuth: item.autoBasicAuth === true,
      createdAt: item.createdAt || '',
      updatedAt: item.updatedAt || ''
    }));
}

async function activateSessionFromPayload(payload) {
  if (!chrome.storage.session || !Array.isArray(payload?.credentials)) {
    throw new Error('session-storage-unavailable');
  }
  await withSessionStorage(() => chrome.storage.session.set({
    [SESSION_KEY]: { credentials: toSessionCredentials(payload.credentials) },
    [SESSION_ACTIVITY_KEY]: Date.now()
  }));
}

async function clearPendingCaptureRecord(captureId) {
  const captures = await getPendingCaptures();
  await chrome.storage.session.set({ [CAPTURES_KEY]: captures.filter((item) => item.id !== captureId) });
  const selected = await chrome.storage.session.get(SELECTED_CAPTURE_KEY);
  if (selected[SELECTED_CAPTURE_KEY] === captureId) await chrome.storage.session.remove(SELECTED_CAPTURE_KEY);
  const routes = await getFrameRoutes();
  let changed = false;
  for (const [id, route] of Object.entries(routes)) {
    if (route.captureId === captureId) { delete routes[id]; changed = true; }
  }
  if (changed) await chrome.storage.session.set({ [FRAME_ROUTES_KEY]: routes });
}

function classifyCapture(credentials, capture) {
  if (credentials.some((item) => item.site === capture.site && item.username === capture.username &&
      item.password === capture.password)) return 'alreadySaved';
  if (!capture.username) return 'save';
  const matching = credentials.filter((item) => item.site === capture.site && item.username === capture.username);
  if (matching.length === 1) return 'update';
  if (matching.length > 1) return 'ambiguous';
  return 'save';
}

async function getActiveSession({ touch = true } = {}) {
  if (!chrome.storage.session) return null;
  return withSessionStorage(async () => {
    const stored = await chrome.storage.session.get([SESSION_KEY, SESSION_ACTIVITY_KEY]);
    const session = stored[SESSION_KEY];
    if (!session || !Array.isArray(session.credentials)) return null;
    // Older sessions stored the activity timestamp with the credentials.
    let lastActivityAt = Number(stored[SESSION_ACTIVITY_KEY] ?? session.lastActivityAt ?? 0);
    const now = Date.now();
    if (!lastActivityAt || now - lastActivityAt >= IDLE_TIMEOUT_MS) {
      await clearStoredSession();
      return null;
    }
    if (touch && now - lastActivityAt >= SESSION_TOUCH_INTERVAL_MS) {
      lastActivityAt = now;
      await chrome.storage.session.set({ [SESSION_ACTIVITY_KEY]: lastActivityAt });
    }
    return { credentials: session.credentials, lastActivityAt };
  });
}

async function getFrameRoutes() {
  if (!chrome.storage.session) return {};
  const stored = await chrome.storage.session.get(FRAME_ROUTES_KEY);
  const routes = stored[FRAME_ROUTES_KEY] && typeof stored[FRAME_ROUTES_KEY] === 'object'
    ? stored[FRAME_ROUTES_KEY] : {};
  const now = Date.now();
  let changed = false;
  for (const [id, route] of Object.entries(routes)) {
    if (!route || !Number(route.createdAt) || now - Number(route.createdAt) > FRAME_ROUTE_TTL_MS) {
      delete routes[id];
      changed = true;
    }
  }
  if (changed) await chrome.storage.session.set({ [FRAME_ROUTES_KEY]: routes });
  return routes;
}

async function saveFrameRoute(route) {
  const routes = await getFrameRoutes();
  routes[route.id] = route;
  const ids = Object.keys(routes);
  if (ids.length > 100) {
    ids.sort((a, b) => Number(routes[a]?.createdAt || 0) - Number(routes[b]?.createdAt || 0));
    for (const id of ids.slice(0, ids.length - 100)) delete routes[id];
  }
  await chrome.storage.session.set({ [FRAME_ROUTES_KEY]: routes });
}

async function getAuthorizedFrameRoute(requestId, sender, expectedFrameId = 0) {
  if (!requestId || !sender?.tab || !Number.isInteger(sender.tab.id) || sender.frameId !== expectedFrameId) return null;
  const routes = await getFrameRoutes();
  const route = routes[String(requestId)];
  if (!route || route.tabId !== sender.tab.id || Date.now() - route.createdAt > FRAME_ROUTE_TTL_MS) return null;
  return route;
}

async function sendToMainFrame(tabId, message) {
  if (!chrome.tabs?.sendMessage) return false;
  try {
    const response = await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
    return response?.ok !== false;
  } catch {
    return false;
  }
}

async function getPendingCaptures() {
  if (!chrome.storage.session) return [];
  const stored = await chrome.storage.session.get(CAPTURES_KEY);
  const captures = Array.isArray(stored[CAPTURES_KEY]) ? stored[CAPTURES_KEY] : [];
  const valid = captures.filter((item) => item && item.id && Number(item.expiresAt) > Date.now());
  if (valid.length !== captures.length) await chrome.storage.session.set({ [CAPTURES_KEY]: valid });
  return valid;
}

async function handleMessage(message, sender) {
  if (!message || typeof message.type !== 'string') return { ok: false };

  if (message.type === 'localVault:unlockFromPage') {
    const pageUrl = parseWebUrl(sender?.url);
    const requestedSite = String(message.site || '').toLowerCase();
    const masterPassword = typeof message.masterPassword === 'string' ? message.masterPassword : '';
    if (!pageUrl || !sender?.tab || !Number.isInteger(sender.tab.id) || !Number.isInteger(sender.frameId)) {
      return { ok: false, reason: 'not-authorized' };
    }
    if (!requestedSite || !masterPassword || masterPassword.length > 1024) {
      return { ok: false, reason: 'invalid-request' };
    }

    // A direct page can unlock only for its own exact hostname:port. When the
    // picker is rendered in the top frame for an embedded login, require the
    // short-lived route token previously issued for that exact child frame.
    if (message.requestId) {
      if (sender.frameId !== 0) return { ok: false, reason: 'not-authorized' };
      const route = await getAuthorizedFrameRoute(String(message.requestId), sender, 0);
      if (!route || route.kind !== 'picker' || route.site !== requestedSite) {
        return { ok: false, reason: 'route-expired' };
      }
    } else if (requestedSite !== pageUrl.host.toLowerCase()) {
      return { ok: false, reason: 'site-mismatch' };
    }

    if (typeof VaultCore === 'undefined' || typeof VaultCore.unlockVault !== 'function') {
      return { ok: false, reason: 'vault-core-unavailable' };
    }
    let payload;
    try {
      payload = await VaultCore.unlockVault(masterPassword);
    } catch {
      // Avoid exposing whether a password mismatch or an invalid envelope caused failure.
      return { ok: false, reason: 'unlock-failed' };
    }
    if (!chrome.storage.session || !Array.isArray(payload?.credentials)) {
      return { ok: false, reason: 'session-storage-unavailable' };
    }
    await activateSessionFromPayload(payload);
    // Only a boolean success leaves the background; decrypted credentials stay here.
    return { ok: true, unlocked: true };
  }

  if (message.type === 'localVault:setSession') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    if (!chrome.storage.session) return { ok: false, reason: 'session-storage-unavailable' };
    const credentials = Array.isArray(message.credentials) ? message.credentials : [];
    await activateSessionFromPayload({ credentials });
    return { ok: true };
  }

  if (message.type === 'localVault:lockSession') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    await clearSession();
    return { ok: true };
  }

  if (message.type === 'localVault:touchSession') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    const session = await getActiveSession();
    return { ok: Boolean(session) };
  }

  if (message.type === 'localVault:armOneShotBasicAuth') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    const site = String(message.site || '').toLowerCase();
    const credentialId = String(message.credentialId || '');
    const tabId = Number(message.tabId);
    if (!site || !credentialId || !Number.isInteger(tabId)) return { ok: false, reason: 'invalid-request' };
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { return { ok: false, reason: 'tab-unavailable' }; }
    const tabUrl = parseWebUrl(tab?.url);
    if (!tabUrl || tabUrl.host.toLowerCase() !== site) return { ok: false, reason: 'site-mismatch' };
    const session = await getActiveSession();
    if (!session) return { ok: false, reason: 'locked' };
    if (!session.credentials.some((item) => item.id === credentialId && item.site === site)) {
      return { ok: false, reason: 'credential-not-found' };
    }
    await chrome.storage.session.set({ [BASIC_ONESHOT_KEY]: {
      credentialId, site, tabId, expiresAt: Date.now() + 15000
    } });
    return { ok: true, expiresInMs: 15000 };
  }

  if (message.type === 'localVault:clearOneShotBasicAuth') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    await chrome.storage.session.remove(BASIC_ONESHOT_KEY);
    return { ok: true };
  }

  // The toolbar popup is short-lived and closes when browser-native auth UI takes focus.
  // Let trusted extension pages resume an existing unlocked session without saving the master password.
  if (message.type === 'localVault:getSessionStatus') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized', unlocked: false, credentials: [] };
    const session = await getActiveSession();
    if (!session) return { ok: true, unlocked: false, credentials: [] };
    const site = String(message.site || '').toLowerCase();
    const credentials = session.credentials
      .filter((item) => item && site && item.site === site)
      .map((item) => ({
        id: item.id, site: item.site, title: item.title, username: item.username,
        authType: item.authType === 'basic' ? 'basic' : 'form',
        autoBasicAuth: item.autoBasicAuth === true,
        updatedAt: item.updatedAt || ''
      }));
    return { ok: true, unlocked: true, credentials, lastActivityAt: session.lastActivityAt };
  }

  // Release only one explicitly selected credential to the trusted toolbar popup.
  if (message.type === 'localVault:getSessionCredentialForExtension') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    const site = String(message.site || '').toLowerCase();
    const credentialId = String(message.credentialId || '');
    const session = await getActiveSession();
    if (!session) return { ok: false, reason: 'locked' };
    const credential = session.credentials.find((item) => item.id === credentialId && item.site === site);
    if (!credential) return { ok: false, reason: 'credential-not-found' };
    return { ok: true, credential: { ...credential } };
  }

  // Add/edit from the toolbar popup. The popup provides the master password inline;
  // this trusted extension-only handler decrypts, mutates, and re-encrypts the vault.
  // It never returns passwords in its response.
  if (message.type === 'localVault:saveCredentialFromPopup') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    if (typeof VaultCore === 'undefined' || typeof VaultCore.unlockVault !== 'function' ||
        typeof VaultCore.saveVault !== 'function' || typeof VaultCore.makeCredential !== 'function') {
      return { ok: false, reason: 'vault-core-unavailable' };
    }
    const masterPassword = typeof message.masterPassword === 'string' ? message.masterPassword : '';
    const fields = message.credential && typeof message.credential === 'object' ? message.credential : {};
    const editingId = String(message.editingId || '');
    if (!masterPassword || typeof fields.site !== 'string' || typeof fields.password !== 'string' ||
        !fields.site.trim() || !fields.password || fields.password.length > 4096) {
      return { ok: false, reason: 'invalid-request' };
    }
    if (String(fields.username || '').length > 1024 || String(fields.title || '').length > 160 ||
        String(fields.notes || '').length > 10000) return { ok: false, reason: 'field-too-long' };

    let payload;
    try { payload = await VaultCore.unlockVault(masterPassword); }
    catch { return { ok: false, reason: 'unlock-failed' }; }
    if (!Array.isArray(payload?.credentials)) return { ok: false, reason: 'invalid-vault' };

    let existing = null;
    if (editingId) {
      existing = payload.credentials.find((item) => item.id === editingId) || null;
      if (!existing) return { ok: false, reason: 'credential-not-found' };
    }

    let updated;
    try {
      updated = VaultCore.makeCredential({
        id: existing?.id,
        createdAt: existing?.createdAt,
        title: fields.title,
        site: fields.site,
        username: fields.username,
        password: fields.password,
        notes: fields.notes,
        authType: existing?.authType || 'form',
        autoBasicAuth: fields.autoBasicAuth === true
      });
    } catch (error) {
      return { ok: false, reason: 'invalid-credential', message: String(error?.message || 'Check the credential fields.') };
    }

    if (existing) {
      const index = payload.credentials.findIndex((item) => item.id === existing.id);
      payload.credentials[index] = updated;
    } else {
      payload.credentials.unshift(updated);
    }

    try { await VaultCore.saveVault(masterPassword, payload); }
    catch (error) { return { ok: false, reason: error?.code === 'vault-changed' ? 'vault-changed' : 'save-failed' }; }
    try { await activateSessionFromPayload(payload); }
    catch { return { ok: false, reason: 'session-update-failed' }; }

    const credentials = payload.credentials.filter((item) => item.site === updated.site).map((item) => ({
      id: item.id, site: item.site, title: item.title, username: item.username,
      authType: item.authType === 'basic' ? 'basic' : 'form',
      autoBasicAuth: item.autoBasicAuth === true, updatedAt: item.updatedAt || ''
    }));
    return { ok: true, action: existing ? 'updated' : 'saved', credentialId: updated.id, site: updated.site, credentials };
  }

  if (message.type === 'localVault:requestTopFramePicker') {
    const pageUrl = parseWebUrl(sender?.url);
    const requestId = String(message.requestId || '');
    if (!pageUrl || !sender?.tab || !Number.isInteger(sender.tab.id) || !Number.isInteger(sender.frameId) || sender.frameId === 0) {
      return { ok: false, reason: 'not-an-embedded-frame' };
    }
    if (!/^[a-f0-9-]{16,64}$/i.test(requestId) || String(message.site || '').toLowerCase() !== pageUrl.host.toLowerCase()) {
      return { ok: false, reason: 'site-mismatch' };
    }
    const routes = await getFrameRoutes();
    for (const [id, route] of Object.entries(routes)) {
      if (route.tabId === sender.tab.id && route.frameId === sender.frameId && id !== requestId) delete routes[id];
    }
    routes[requestId] = {
      id: requestId,
      tabId: sender.tab.id,
      frameId: sender.frameId,
      site: pageUrl.host.toLowerCase(),
      fieldType: String(message.fieldType || 'login').slice(0, 32),
      hasCandidate: message.hasCandidate === true,
      secure: pageUrl.protocol === 'https:',
      kind: 'picker',
      createdAt: Date.now()
    };
    await chrome.storage.session.set({ [FRAME_ROUTES_KEY]: routes });
    const delivered = await sendToMainFrame(sender.tab.id, {
      type: 'localVault:topFramePicker', requestId, site: pageUrl.host.toLowerCase(),
      fieldType: String(message.fieldType || 'login').slice(0, 32),
      hasCandidate: message.hasCandidate === true, secure: pageUrl.protocol === 'https:'
    });
    if (!delivered) {
      const latest = await getFrameRoutes();
      delete latest[requestId];
      await chrome.storage.session.set({ [FRAME_ROUTES_KEY]: latest });
      return { ok: false, reason: 'top-frame-unavailable' };
    }
    return { ok: true, requestId };
  }

  if (message.type === 'localVault:getRoutedMatches') {
    const route = await getAuthorizedFrameRoute(message.requestId, sender, 0);
    if (!route || route.kind !== 'picker') return { ok: false, reason: 'route-expired', credentials: [] };
    const session = await getActiveSession();
    if (!session) return { ok: false, locked: true, credentials: [] };
    const credentials = session.credentials
      .filter((item) => item.site === route.site)
      .map((item) => ({ id: item.id, site: item.site, title: item.title, username: item.username, authType: item.authType }));
    return { ok: true, locked: false, credentials };
  }

  if (message.type === 'localVault:fillRoutedCredential') {
    const route = await getAuthorizedFrameRoute(message.requestId, sender, 0);
    if (!route || route.kind !== 'picker' || !chrome.tabs?.sendMessage) return { ok: false, reason: 'route-expired' };
    const credentialId = String(message.credentialId || '');
    if (!credentialId) return { ok: false, reason: 'credential-required' };
    const session = await getActiveSession();
    if (!session) return { ok: false, reason: 'locked' };
    const credential = session.credentials.find((item) =>
      item.id === credentialId && item.site === route.site);
    if (!credential) return { ok: false, reason: 'credential-not-found' };
    try {
      const result = await chrome.tabs.sendMessage(route.tabId, {
        type: 'localVault:fillIntoFrame', requestId: route.id,
        credential: {
          id: credential.id, site: credential.site, title: credential.title,
          username: credential.username, password: credential.password, authType: credential.authType
        }
      }, { frameId: route.frameId });
      if (!result?.ok) return { ok: false, reason: result?.reason || 'fill-failed' };
      return { ok: true, filled: result.filled === 'username' ? 'username' : 'password' };
    } catch {
      return { ok: false, reason: 'frame-unavailable' };
    }
  }

  if (message.type === 'localVault:saveCurrentFrameLogin') {
    const route = await getAuthorizedFrameRoute(message.requestId, sender, 0);
    if (!route || route.kind !== 'picker' || !chrome.tabs?.sendMessage) return { ok: false, reason: 'route-expired' };
    try {
      const result = await chrome.tabs.sendMessage(route.tabId, {
        type: 'localVault:saveCurrentLoginFromFrame', requestId: route.id
      }, { frameId: route.frameId });
      return result?.ok ? { ok: true, alreadySaved: result.alreadySaved === true } : { ok: false, reason: result?.reason || 'save-failed' };
    } catch {
      return { ok: false, reason: 'frame-unavailable' };
    }
  }

  if (message.type === 'localVault:clearRoutedPendingCapture') {
    const route = await getAuthorizedFrameRoute(message.requestId, sender, 0);
    const captureId = String(message.captureId || '');
    if (!route || route.kind !== 'save' || route.captureId !== captureId) return { ok: false, reason: 'route-expired' };
    const captures = await getPendingCaptures();
    await chrome.storage.session.set({ [CAPTURES_KEY]: captures.filter((item) => item.id !== captureId) });
    const selected = await chrome.storage.session.get(SELECTED_CAPTURE_KEY);
    if (selected[SELECTED_CAPTURE_KEY] === captureId) await chrome.storage.session.remove(SELECTED_CAPTURE_KEY);
    const routes = await getFrameRoutes();
    delete routes[route.id];
    await chrome.storage.session.set({ [FRAME_ROUTES_KEY]: routes });
    return { ok: true };
  }

  if (message.type === 'localVault:getMatches') {
    const pageUrl = parseWebUrl(sender?.url);
    if (!pageUrl) return { ok: false, locked: false, reason: 'unsupported-page', credentials: [] };
    const requestedSite = String(message.site || '').toLowerCase();
    if (requestedSite !== pageUrl.host.toLowerCase()) {
      return { ok: false, locked: false, reason: 'site-mismatch', credentials: [] };
    }
    const session = await getActiveSession();
    if (!session) return { ok: false, locked: true, reason: 'locked', credentials: [] };
    const credentials = session.credentials
      .filter((item) => item && typeof item === 'object' && item.site === requestedSite)
      .map((item) => ({ id: item.id, site: item.site, title: item.title, username: item.username, authType: item.authType }));
    return { ok: true, locked: false, credentials };
  }

  if (message.type === 'localVault:getCredential') {
    const pageUrl = parseWebUrl(sender?.url);
    if (!pageUrl) return { ok: false, reason: 'not-authorized' };
    const requestedSite = String(message.site || '').toLowerCase();
    if (requestedSite !== pageUrl.host.toLowerCase()) return { ok: false, reason: 'site-mismatch' };
    const credentialId = String(message.credentialId || '');
    if (!credentialId) return { ok: false, reason: 'credential-required' };
    const session = await getActiveSession();
    if (!session) return { ok: false, reason: 'locked' };
    const credential = session.credentials.find((item) =>
      item.id === credentialId && item.site === requestedSite);
    if (!credential) return { ok: false, reason: 'credential-not-found' };
    return { ok: true, credential: {
      id: credential.id, site: credential.site, title: credential.title,
      username: credential.username, password: credential.password, authType: credential.authType
    } };
  }

  if (message.type === 'localVault:queueCapture') {
    const pageUrl = parseWebUrl(sender?.url);
    if (!pageUrl || String(message.site || '').toLowerCase() !== pageUrl.host.toLowerCase()) {
      return { ok: false, reason: 'site-mismatch' };
    }
    const password = typeof message.password === 'string' ? message.password.slice(0, 4096) : '';
    if (!password) return { ok: false, reason: 'password-required' };
    const username = String(message.username || '').slice(0, 1024);
    const active = await getActiveSession();
    const captures = await getPendingCaptures();
    const capture = {
      id: crypto.randomUUID(),
      site: pageUrl.host.toLowerCase(),
      title: String(message.title || pageUrl.hostname).slice(0, 160),
      username,
      password,
      authType: 'form',
      createdAt: Date.now(),
      expiresAt: Date.now() + CAPTURE_TTL_MS,
      suggestedAction: active ? 'save' : 'unknown'
    };
    if (active) {
      capture.suggestedAction = classifyCapture(active.credentials, capture);
      if (capture.suggestedAction === 'alreadySaved') return { ok: true, alreadySaved: true, suggestedAction: 'alreadySaved' };
    }
    // Deduplicate simultaneous submit/input notifications for the same site and username.
    const kept = captures.filter((item) => !(item.site === capture.site && item.username === capture.username));
    kept.unshift(capture);
    await chrome.storage.session.set({ [CAPTURES_KEY]: kept.slice(0, 10) });
    if (Number.isInteger(sender?.frameId) && sender.frameId > 0 &&
        sender.tab && Number.isInteger(sender.tab.id)) {
      const requestId = crypto.randomUUID();
      const routes = await getFrameRoutes();
      for (const [id, route] of Object.entries(routes)) {
        if (route.tabId === sender.tab.id && route.frameId === sender.frameId) delete routes[id];
      }
      routes[requestId] = {
        id: requestId, tabId: sender.tab.id, frameId: sender.frameId, site: capture.site,
        secure: pageUrl.protocol === 'https:', kind: 'save', captureId: capture.id, createdAt: Date.now()
      };
      await chrome.storage.session.set({ [FRAME_ROUTES_KEY]: routes });
      await sendToMainFrame(sender.tab.id, {
        type: 'localVault:topFrameSavePrompt', requestId,
        capture: { id: capture.id, site: capture.site, title: capture.title, username: capture.username, password: capture.password,
          suggestedAction: capture.suggestedAction, createdAt: capture.createdAt, expiresAt: capture.expiresAt }
      });
    }
    return {
      ok: true, captureId: capture.id, suggestedAction: capture.suggestedAction,
      routedToTop: Number.isInteger(sender?.frameId) && sender.frameId > 0
    };
  }

  if (message.type === 'localVault:updatePendingCaptureFromPage') {
    const pageUrl = parseWebUrl(sender?.url);
    const site = String(message.site || '').toLowerCase();
    const captureId = String(message.captureId || '');
    const username = String(message.username || '').slice(0, 1024);
    const password = typeof message.password === 'string' ? message.password.slice(0, 4096) : '';
    if (!pageUrl || !sender?.tab || !Number.isInteger(sender.frameId) || !site || !captureId || !password) {
      return { ok: false, reason: 'invalid-request' };
    }

    if (message.requestId) {
      if (sender.frameId !== 0) return { ok: false, reason: 'not-authorized' };
      const route = await getAuthorizedFrameRoute(String(message.requestId), sender, 0);
      if (!route || route.kind !== 'save' || route.captureId !== captureId || route.site !== site) {
        return { ok: false, reason: 'route-expired' };
      }
    } else if (pageUrl.host.toLowerCase() !== site) {
      return { ok: false, reason: 'site-mismatch' };
    }

    const captures = await getPendingCaptures();
    const capture = captures.find((item) => item.id === captureId && item.site === site);
    if (!capture || Number(capture.expiresAt) <= Date.now()) return { ok: false, reason: 'capture-expired' };
    capture.username = username;
    capture.password = password;
    capture.title = String(message.title || capture.title || pageUrl.hostname).slice(0, 160);

    const session = await getActiveSession();
    capture.suggestedAction = session ? classifyCapture(session.credentials, capture) : 'unknown';
    if (capture.suggestedAction === 'alreadySaved') {
      await clearPendingCaptureRecord(captureId);
      return { ok: true, alreadySaved: true, suggestedAction: 'alreadySaved' };
    }
    await chrome.storage.session.set({ [CAPTURES_KEY]: captures });
    return { ok: true, suggestedAction: capture.suggestedAction };
  }

  if (message.type === 'localVault:commitPendingCaptureFromPage') {
    const pageUrl = parseWebUrl(sender?.url);
    const site = String(message.site || '').toLowerCase();
    const captureId = String(message.captureId || '');
    const masterPassword = typeof message.masterPassword === 'string' ? message.masterPassword : '';
    if (!pageUrl || !sender?.tab || !Number.isInteger(sender.frameId) || !site || !captureId || !masterPassword) {
      return { ok: false, reason: 'invalid-request' };
    }

    if (message.requestId) {
      if (sender.frameId !== 0) return { ok: false, reason: 'not-authorized' };
      const route = await getAuthorizedFrameRoute(String(message.requestId), sender, 0);
      if (!route || route.kind !== 'save' || route.captureId !== captureId || route.site !== site) {
        return { ok: false, reason: 'route-expired' };
      }
    } else if (pageUrl.host.toLowerCase() !== site) {
      return { ok: false, reason: 'site-mismatch' };
    }

    const capture = (await getPendingCaptures()).find((item) => item.id === captureId && item.site === site);
    if (!capture) return { ok: false, reason: 'capture-expired' };
    if (Number(capture.expiresAt) <= Date.now()) return { ok: false, reason: 'capture-expired' };
    if (typeof VaultCore === 'undefined' || typeof VaultCore.unlockVault !== 'function' || typeof VaultCore.saveVault !== 'function') {
      return { ok: false, reason: 'vault-core-unavailable' };
    }

    let payload;
    try { payload = await VaultCore.unlockVault(masterPassword); }
    catch { return { ok: false, reason: 'unlock-failed' }; }
    if (!Array.isArray(payload?.credentials)) return { ok: false, reason: 'invalid-vault' };

    const action = classifyCapture(payload.credentials, capture);
    if (action === 'alreadySaved') {
      await activateSessionFromPayload(payload);
      await clearPendingCaptureRecord(captureId);
      return { ok: true, action: 'alreadySaved', site, username: capture.username };
    }
    if (action === 'ambiguous' && message.forceNew !== true) {
      // Do not overwrite one of several accounts with the same site+username.
      await activateSessionFromPayload(payload);
      return { ok: false, reason: 'ambiguous-match' };
    }

    let finalAction = 'saved';
    if (action === 'update') {
      const index = payload.credentials.findIndex((item) => item.site === capture.site && item.username === capture.username);
      if (index < 0) return { ok: false, reason: 'credential-changed' };
      const existing = payload.credentials[index];
      payload.credentials[index] = VaultCore.makeCredential({
        id: existing.id, createdAt: existing.createdAt,
        title: capture.title || existing.title, site: capture.site,
        username: capture.username, password: capture.password,
        notes: existing.notes || '', authType: existing.authType || 'form',
        autoBasicAuth: existing.autoBasicAuth === true,
      });
      finalAction = 'updated';
    } else {
      payload.credentials.unshift(VaultCore.makeCredential({
        title: capture.title, site: capture.site, username: capture.username, password: capture.password,
        notes: '', authType: 'form', autoBasicAuth: false
      }));
    }

    try { await VaultCore.saveVault(masterPassword, payload); }
    catch (error) { return { ok: false, reason: error?.code === 'vault-changed' ? 'vault-changed' : 'save-failed' }; }
    await activateSessionFromPayload(payload);
    await clearPendingCaptureRecord(captureId);
    return { ok: true, action: finalAction, site, username: capture.username };
  }

  if (message.type === 'localVault:getPendingForPage') {
    const pageUrl = parseWebUrl(sender?.url);
    if (!pageUrl) return { ok: true, captures: [] };
    const captures = (await getPendingCaptures()).filter((item) => item.site === pageUrl.host.toLowerCase());
    // Never send candidate passwords back into a page's content-script context.
    return {
      ok: true,
      captures: captures.map((item) => ({
        id: item.id, site: item.site, title: item.title, username: item.username,
        createdAt: item.createdAt, expiresAt: item.expiresAt
      }))
    };
  }

  if (message.type === 'localVault:getPendingCaptures') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized', captures: [] };
    const captures = await getPendingCaptures();
    const stored = await chrome.storage.session.get(SELECTED_CAPTURE_KEY);
    const selectedId = stored[SELECTED_CAPTURE_KEY];
    captures.sort((a, b) => (a.id === selectedId ? -1 : b.id === selectedId ? 1 : b.createdAt - a.createdAt));
    return { ok: true, captures };
  }

  if (message.type === 'localVault:clearPendingCapture') {
    const captureId = String(message.captureId || '');
    const captures = await getPendingCaptures();
    if (!isExtensionPage(sender)) {
      const pageUrl = parseWebUrl(sender?.url);
      const capture = captures.find((item) => item.id === captureId);
      if (!pageUrl || !capture || capture.site !== pageUrl.host.toLowerCase()) return { ok: false, reason: 'not-authorized' };
    }
    await chrome.storage.session.set({ [CAPTURES_KEY]: captures.filter((item) => item.id !== captureId) });
    const stored = await chrome.storage.session.get(SELECTED_CAPTURE_KEY);
    if (stored[SELECTED_CAPTURE_KEY] === captureId) await chrome.storage.session.remove(SELECTED_CAPTURE_KEY);
    return { ok: true };
  }

  if (message.type === 'localVault:openManager') {
    if (!parseWebUrl(sender?.url)) return { ok: false };
    await chrome.runtime.openOptionsPage();
    return { ok: true };
  }

  return { ok: false };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((error) => {
      console.error('Local Vault background message failed:', error);
      sendResponse({ ok: false, reason: 'internal-error' });
    });
  return true;
});

async function respondToBasicAuth(details, callback) {
  try {
    const now = Date.now();
    for (const [requestId, attemptedAt] of authAttempts) {
      if (now - attemptedAt > 60_000) authAttempts.delete(requestId);
    }
    if (!details || details.isProxy || String(details.scheme || '').toLowerCase() !== 'basic') {
      callback({});
      return;
    }
    const requestId = String(details.requestId || '');
    const url = parseWebUrl(details.url);
    if (!url) { callback({}); return; }

    // A user can explicitly choose one credential for a single challenge from the toolbar
    // popup. This works even when persistent automatic Basic Auth is disabled for that entry.
    const armedStore = await chrome.storage.session.get(BASIC_ONESHOT_KEY);
    const armed = armedStore[BASIC_ONESHOT_KEY];
    if (armed && Number(armed.expiresAt) <= now) await chrome.storage.session.remove(BASIC_ONESHOT_KEY);
    const oneShotMatches = armed && Number(armed.expiresAt) > now &&
      Number(details.tabId) === Number(armed.tabId) && url.host.toLowerCase() === armed.site;
    const session = await getActiveSession();
    if (!session) { callback({}); return; }

    if (oneShotMatches) {
      const selected = session.credentials.find((item) => item.id === armed.credentialId && item.site === armed.site);
      // Consume before returning credentials so a failed password cannot loop forever.
      await chrome.storage.session.remove(BASIC_ONESHOT_KEY);
      if (!selected) { callback({}); return; }
      if (requestId) authAttempts.set(requestId, now);
      callback({ authCredentials: { username: selected.username, password: selected.password } });
      return;
    }

    if (requestId && authAttempts.has(requestId)) {
      // A credential was already tried. Keep the guard for this request so a bad password cannot loop.
      callback({});
      return;
    }
    const matches = session.credentials.filter((item) => item.autoBasicAuth === true && item.site === url.host.toLowerCase());
    // Never guess between multiple Basic Auth entries for the same exact host:port.
    if (matches.length !== 1) { callback({}); return; }
    if (requestId) authAttempts.set(requestId, now);
    callback({ authCredentials: { username: matches[0].username, password: matches[0].password } });
  } catch (error) {
    console.warn('Local Vault could not answer HTTP Basic Auth:', error);
    callback({});
  }
}

if (chrome.webRequest?.onAuthRequired) {
  chrome.webRequest.onAuthRequired.addListener(
    respondToBasicAuth,
    { urls: ['http://*/*', 'https://*/*'] },
    ['asyncBlocking']
  );
}


if (chrome.tabs?.onUpdated?.addListener) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo?.status !== 'complete' || !chrome.storage.session) return;
    chrome.storage.session.get(BASIC_ONESHOT_KEY).then((stored) => {
      const armed = stored[BASIC_ONESHOT_KEY];
      if (armed && Number(armed.tabId) === Number(tabId)) {
        return chrome.storage.session.remove(BASIC_ONESHOT_KEY);
      }
      return undefined;
    }).catch(() => {});
  });
}

if (chrome.alarms) {
  chrome.alarms.create('local-vault-idle-lock', { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== 'local-vault-idle-lock') return;
    await getActiveSession({ touch: false });
  });
}

chrome.runtime.onInstalled.addListener(() => { initializeSessionStorage(); });
chrome.runtime.onStartup.addListener(async () => {
  await initializeSessionStorage();
  await clearSession();
  await chrome.storage.session?.remove([CAPTURES_KEY, SELECTED_CAPTURE_KEY]);
});
initializeSessionStorage();


// Optional encrypted-file mirror. File contents are always the already-encrypted
// envelope from chrome.storage.local; the master password is never written.
async function ensureLocalVaultOffscreen() {
  if (!chrome.offscreen) return false;
  const url = chrome.runtime.getURL('offscreen.html');
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (contexts.length) return true;
  } catch { /* Older Chromium: attempt create and handle an already-exists error. */ }
  try {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['LOCAL_STORAGE'], justification: 'Mirror the encrypted vault envelope to a user-selected local file.' });
    return true;
  } catch (error) {
    if (String(error?.message || '').toLowerCase().includes('single offscreen')) return true;
    console.warn('Local Vault could not start file sync:', error);
    return false;
  }
}
if (chrome.storage.onChanged?.addListener) chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.localVaultEncrypted?.newValue) return;
  // A newly created/replaced browser vault must never overwrite a previously
  // selected backup automatically. The user must successfully Reload passwords
  // or explicitly Update file to establish the mirror baseline.
  if (!changes.localVaultEncrypted.oldValue) return;
  (async () => {
    const settings = await chrome.storage.local.get(['localVaultFileSyncEnabled', 'localVaultFileSyncReady']);
    if (settings.localVaultFileSyncEnabled !== true || settings.localVaultFileSyncReady !== true) return;
    const ready = await ensureLocalVaultOffscreen();
    if (!ready) return;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'localVault:writeEncryptedFile' });
      if (result && result.ok === false && result.reason !== 'not-configured') console.warn('Local Vault encrypted file sync:', result.reason);
    } catch (error) { console.warn('Local Vault encrypted file sync failed:', error); }
  })();
});
