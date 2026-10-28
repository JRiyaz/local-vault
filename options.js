(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let sessionPassword = '';
  let vault = null;
  let editingId = null;
  let pendingCaptureId = null;
  let openingPendingCapture = false;
  let lockTimer = null;

  const hide = (id, value = true) => $(id).classList.toggle('hidden', value);
  const setMessage = (id, text, success = false) => {
    const element = $(id);
    element.textContent = text || '';
    element.classList.toggle('success', Boolean(text && success));
  };
  async function publishSessionVault() {
    if (!vault) return;
    try {
      await chrome.runtime.sendMessage({ type: 'localVault:setSession', credentials: vault.credentials });
      await chrome.runtime.sendMessage({ type: 'localVault:sessionChanged' });
    } catch { /* The encrypted vault remains available even if session autofill is unavailable. */ }
  }

  async function clearSessionVault() {
    try { await chrome.runtime.sendMessage({ type: 'localVault:lockSession' }); } catch { /* Ignore if the worker is unavailable. */ }
  }

  const setBusy = (button, busy, label = 'Working…') => {
    if (busy) {
      button.dataset.originalText = button.textContent;
      button.textContent = label;
      button.disabled = true;
    } else {
      button.textContent = button.dataset.originalText || button.textContent;
      button.disabled = false;
    }
  };

  async function initialize() {
    await VaultCore.restrictStorageAccess();
    if (await VaultCore.hasVault()) {
      hide('setupScreen');
      hide('unlockScreen', false);
    } else {
      hide('unlockScreen');
      hide('setupScreen', false);
    }
  }

  async function setupVault(event) {
    event.preventDefault();
    const button = $('btnSetup');
    const password = $('setupPassword').value;
    const confirm = $('setupConfirm').value;
    setMessage('setupMessage', '');
    if (password !== confirm) {
      setMessage('setupMessage', 'The master passwords do not match.');
      return;
    }
    setBusy(button, true, 'Creating vault…');
    try {
      vault = await VaultCore.createVault(password);
      sessionPassword = password;
      await publishSessionVault();
      $('setupPassword').value = '';
      $('setupConfirm').value = '';
      enterApp();
      showToast('Your encrypted vault is ready.');
    } catch (error) {
      setMessage('setupMessage', error.message || 'Could not create the vault.');
    } finally {
      setBusy(button, false);
    }
  }

  async function unlockVault(event) {
    event.preventDefault();
    const button = $('btnUnlock');
    const password = $('unlockPassword').value;
    setMessage('unlockMessage', '');
    setBusy(button, true, 'Decrypting…');
    try {
      vault = await VaultCore.unlockVault(password);
      sessionPassword = password;
      await publishSessionVault();
      $('unlockPassword').value = '';
      enterApp();
    } catch (error) {
      setMessage('unlockMessage', error.message || 'Could not unlock the vault.');
    } finally {
      setBusy(button, false);
    }
  }

  function enterApp() {
    hide('setupScreen');
    hide('unlockScreen');
    hide('appScreen', false);
    $('searchInput').value = '';
    renderCredentials();
    resetLockTimer();
    handlePendingCapture().catch(() => {});
  }

  async function lockApp(clearGlobalSession = true) {
    clearTimeout(lockTimer);
    if (clearGlobalSession) await clearSessionVault();
    lockTimer = null;
    sessionPassword = '';
    vault = null;
    editingId = null;
    if ($('credentialDialog').open) $('credentialDialog').close();
    if ($('masterDialog').open) $('masterDialog').close();
    hide('appScreen');
    initialize().catch(() => {
      hide('setupScreen');
      hide('unlockScreen', false);
    });
  }

  function resetLockTimer() {
    clearTimeout(lockTimer);
    if (!sessionPassword) return;
    lockTimer = setTimeout(() => lockApp(false), 5 * 60 * 1000);
  }

  function showToast(text, kind = 'normal') {
    const toast = $('toast');
    toast.textContent = text;
    toast.className = `toast ${kind === 'success' ? 'success-toast' : kind === 'error' ? 'error-toast' : 'normal-toast'}`;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => hide('toast'), 3500);
  }

  function createButton(text, className, onClick, title = '') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    if (title) button.title = title;
    button.addEventListener('click', onClick);
    return button;
  }

  function renderCredentials() {
    const list = $('credentialList');
    list.replaceChildren();
    const credentials = vault?.credentials || [];
    const sites = new Set(credentials.map((entry) => entry.site));
    $('statTotal').textContent = String(credentials.length);
    $('statSites').textContent = String(sites.size);

    const query = $('searchInput').value.trim().toLowerCase();
    const filtered = credentials.filter((entry) => [entry.title, entry.site, entry.username, entry.notes]
      .some((part) => String(part || '').toLowerCase().includes(query)))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    $('resultLabel').textContent = query ? `${filtered.length} of ${credentials.length} logins match your search.` : `${credentials.length} saved ${credentials.length === 1 ? 'login' : 'logins'} across ${sites.size} ${sites.size === 1 ? 'site' : 'sites'}.`;

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const icon = document.createElement('div');
      icon.className = 'empty-icon';
      icon.textContent = query ? '⌕' : '🔑';
      const title = document.createElement('h2');
      title.textContent = query ? 'No matching logins' : 'Your vault is ready';
      const description = document.createElement('p');
      description.className = 'muted';
      description.textContent = query ? 'Try another site, label, or username.' : 'Add your first login, or import a CSV exported from another password manager.';
      empty.append(icon, title, description);
      if (!query) empty.append(createButton('Add your first login', 'btn btn-primary', () => openCredentialDialog()));
      list.append(empty);
      return;
    }

    filtered.forEach((credential) => {
      const card = document.createElement('article');
      card.className = 'credential-card';
      const top = document.createElement('div');
      top.className = 'credential-top';
      const avatar = document.createElement('div');
      avatar.className = 'site-avatar';
      avatar.textContent = (credential.title || credential.site || '?').trim().charAt(0).toUpperCase();
      avatar.setAttribute('aria-hidden', 'true');
      const identity = document.createElement('div');
      identity.className = 'credential-identity';
      const title = document.createElement('div');
      title.className = 'credential-title';
      title.textContent = credential.title || credential.username || 'Saved login';
      const site = document.createElement('div');
      site.className = 'credential-site';
      site.textContent = credential.site;
      identity.append(title, site);
      top.append(avatar, identity);

      const user = document.createElement('div');
      user.className = 'credential-user';
      user.textContent = credential.authType === 'basic'
        ? `${credential.username || 'No username'} · HTTP Basic Auth${credential.allowInsecureHttpBasicAuth ? ' · HTTP allowed (unsafe)' : ''}`
        : (credential.username || 'No username');
      const note = document.createElement('div');
      note.className = 'credential-note';
      note.textContent = credential.notes || '';
      if (!credential.notes) note.classList.add('hidden');

      const actions = document.createElement('div');
      actions.className = 'credential-actions';
      let revealed = false;
      const show = createButton('Show password', 'btn btn-plain btn-small', () => {
        revealed = !revealed;
        passwordText.textContent = revealed ? credential.password : '••••••••••••';
        show.textContent = revealed ? 'Hide password' : 'Show password';
      });
      const passwordText = document.createElement('div');
      passwordText.className = 'credential-site password-display';
      passwordText.textContent = '••••••••••••';
      const copyUser = createButton('Copy username', 'btn btn-plain btn-small', () => copyText(credential.username, 'Username copied.'));
      const copyPass = createButton('Copy password', 'btn btn-plain btn-small', () => copyText(credential.password, 'Password copied.'));
      const edit = createButton('Edit', 'btn btn-plain btn-small', () => openCredentialDialog(credential.id));
      const remove = createButton('Delete', 'btn btn-danger btn-small', () => deleteCredential(credential.id));
      actions.append(show, copyUser, copyPass, edit, remove);
      card.append(top, user, passwordText, note, actions);
      list.append(card);
    });
  }

  async function copyText(value, successText) {
    if (!value) {
      showToast('Nothing to copy for this field.', 'error');
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const input = document.createElement('textarea');
      input.value = value;
      input.setAttribute('readonly', '');
      input.classList.add('clipboard-temp');
      document.body.append(input);
      input.select();
      const copied = document.execCommand('copy');
      input.remove();
      if (!copied) {
        showToast('Copy failed. Select and copy the value manually.', 'error');
        return;
      }
    }
    showToast(successText, 'success');
  }

  function openCredentialDialog(id = null, suggestion = null, captureId = null) {
    editingId = id;
    pendingCaptureId = captureId;
    const existing = id ? vault.credentials.find((item) => item.id === id) : null;
    $('credentialDialogTitle').textContent = existing ? 'Edit login' : 'Add a login';
    $('fieldTitle').value = existing?.title || suggestion?.title || '';
    $('fieldSite').value = existing?.site || suggestion?.site || '';
    $('fieldUsername').value = suggestion?.username ?? existing?.username ?? '';
    $('fieldPassword').value = suggestion?.password ?? existing?.password ?? '';
    $('fieldAuthType').value = suggestion?.authType || existing?.authType || 'form';
    $('fieldAllowInsecureHttpBasicAuth').checked = (suggestion?.allowInsecureHttpBasicAuth ?? existing?.allowInsecureHttpBasicAuth ?? ($('fieldAuthType').value === 'basic')) === true;
    $('insecureBasicAuthField').classList.toggle('hidden', $('fieldAuthType').value !== 'basic');
    $('fieldPassword').type = 'password';
    $('btnTogglePassword').textContent = 'Show';
    $('fieldNotes').value = existing?.notes || '';
    $('btnSaveCredential').textContent = existing ? 'Save changes' : 'Save login';
    setMessage('credentialMessage', '');
    $('credentialDialog').showModal();
    $('fieldTitle').focus();
  }

  async function saveCredential(event) {
    event.preventDefault();
    const button = $('btnSaveCredential');
    setMessage('credentialMessage', '');
    setBusy(button, true, 'Encrypting…');
    try {
      const oldEntry = editingId ? vault.credentials.find((item) => item.id === editingId) : null;
      const updated = VaultCore.makeCredential({
        id: oldEntry?.id,
        createdAt: oldEntry?.createdAt,
        title: $('fieldTitle').value,
        site: $('fieldSite').value,
        username: $('fieldUsername').value,
        password: $('fieldPassword').value,
        notes: $('fieldNotes').value,
        authType: $('fieldAuthType').value,
        allowInsecureHttpBasicAuth: $('fieldAllowInsecureHttpBasicAuth').checked
      });
      if (oldEntry) {
        const index = vault.credentials.findIndex((item) => item.id === oldEntry.id);
        vault.credentials[index] = updated;
      } else {
        vault.credentials.unshift(updated);
      }
      await VaultCore.saveVault(sessionPassword, vault);
      await publishSessionVault();
      if (pendingCaptureId) await clearPendingCapture(pendingCaptureId);
      pendingCaptureId = null;
      $('credentialDialog').close();
      renderCredentials();
      showToast(oldEntry ? 'Login updated and encrypted.' : 'Login saved and encrypted.', 'success');
    } catch (error) {
      setMessage('credentialMessage', error.message || 'Could not save this login.');
    } finally {
      setBusy(button, false);
    }
  }

  async function clearPendingCapture(captureId) {
    if (!captureId) return;
    try { await chrome.runtime.sendMessage({ type: 'localVault:clearPendingCapture', captureId }); } catch { /* The temporary candidate expires automatically. */ }
  }

  async function handlePendingCapture() {
    if (!sessionPassword || !vault || pendingCaptureId || openingPendingCapture) return;
    openingPendingCapture = true;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'localVault:getPendingCaptures' });
      const suggestion = response?.ok && Array.isArray(response.captures) ? response.captures[0] : null;
      if (!suggestion || !suggestion.password || Number(suggestion.expiresAt) <= Date.now()) return;
      const existing = suggestion.username
        ? vault.credentials.find((item) => item.site === suggestion.site && item.username === suggestion.username && (item.authType || 'form') === 'form')
        : null;
      openCredentialDialog(existing?.id || null, suggestion, suggestion.id);
      setMessage('credentialMessage', existing
        ? 'A login with this site and username already exists. Review the suggested password and save to update it.'
        : 'Review the captured login details, then save to add them to your encrypted vault.', false);
    } catch { /* Pending suggestions are optional and expire automatically. */ }
    finally { openingPendingCapture = false; }
  }

  async function cancelCredentialDialog() {
    if (pendingCaptureId) await clearPendingCapture(pendingCaptureId);
    pendingCaptureId = null;
    $('credentialDialog').close();
  }

  async function deleteCredential(id) {
    const credential = vault.credentials.find((item) => item.id === id);
    if (!credential || !window.confirm(`Delete “${credential.title || credential.site}”${credential.username ? ` (${credential.username})` : ''}? This cannot be undone.`)) return;
    try {
      vault.credentials = vault.credentials.filter((item) => item.id !== id);
      await VaultCore.saveVault(sessionPassword, vault);
      await publishSessionVault();
      renderCredentials();
      showToast('Login deleted.', 'success');
    } catch (error) {
      showToast(error.message || 'Could not delete this login.', 'error');
    }
  }

  function downloadText(filename, content, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.classList.add('download-anchor');
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCsv() {
    if (!vault) return;
    const accepted = window.confirm('CSV exports contain your passwords in plain text. Anyone who gets the file can read every exported login. Export only to a trusted location and delete the file when finished. Continue?');
    if (!accepted) return;
    try {
      const csv = VaultCore.exportCsv(vault.credentials);
      const date = new Date().toISOString().slice(0, 10);
      downloadText(`local-vault-${date}.csv`, csv, 'text/csv;charset=utf-8');
      showToast('CSV exported. Keep the file private.', 'success');
    } catch (error) {
      showToast(error.message || 'Could not export CSV.', 'error');
    }
  }

  async function importCsvFile(file) {
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      showToast('CSV is larger than the 25 MB import limit.', 'error');
      return;
    }
    try {
      const parsed = VaultCore.parseCsv(await file.text());
      if (!parsed.credentials.length) {
        showToast(parsed.errors[0] || 'No valid credentials were found in this CSV.', 'error');
        return;
      }
      const note = `Import ${parsed.credentials.length} login(s)?\n\nThey will be added as separate entries. Existing logins will not be overwritten.\nInvalid rows: ${parsed.errors.length}.`;
      if (!window.confirm(note)) return;
      vault.credentials.unshift(...parsed.credentials);
      await VaultCore.saveVault(sessionPassword, vault);
      await publishSessionVault();
      renderCredentials();
      const summary = `Imported ${parsed.credentials.length} login(s).` + (parsed.errors.length ? ` Skipped ${parsed.errors.length} invalid row(s).` : '');
      showToast(summary, 'success');
      if (parsed.errors.length) console.warn('Local Vault CSV import row issues:', parsed.errors);
    } catch (error) {
      showToast(error.message || 'Could not import this CSV.', 'error');
    } finally {
      $('csvFileInput').value = '';
    }
  }

  async function changeMasterPassword(event) {
    event.preventDefault();
    const button = $('btnSaveMaster');
    const nextPassword = $('newMasterPassword').value;
    const confirmation = $('confirmMasterPassword').value;
    setMessage('masterMessage', '');
    if (nextPassword !== confirmation) {
      setMessage('masterMessage', 'The new master passwords do not match.');
      return;
    }
    setBusy(button, true, 'Re-encrypting…');
    try {
      await VaultCore.changeMasterPassword(sessionPassword, nextPassword, vault);
      sessionPassword = nextPassword;
      await publishSessionVault();
      $('newMasterPassword').value = '';
      $('confirmMasterPassword').value = '';
      $('masterDialog').close();
      resetLockTimer();
      showToast('Master password changed. Keep it safe.', 'success');
    } catch (error) {
      setMessage('masterMessage', error.message || 'Could not change the master password.');
    } finally {
      setBusy(button, false);
    }
  }

  $('setupForm').addEventListener('submit', setupVault);
  $('unlockForm').addEventListener('submit', unlockVault);
  $('btnAdd').addEventListener('click', () => openCredentialDialog());
  $('fieldAuthType').addEventListener('change', () => {
    const isBasic = $('fieldAuthType').value === 'basic';
    $('insecureBasicAuthField').classList.toggle('hidden', !isBasic);
    // New Basic Auth entries default to HTTP-compatible for the user's trusted LAN/test use case.
    // Existing records retain their saved choice unless the login type is changed manually.
    if (isBasic) $('fieldAllowInsecureHttpBasicAuth').checked = true;
    else $('fieldAllowInsecureHttpBasicAuth').checked = false;
  });

  $('btnImport').addEventListener('click', () => $('csvFileInput').click());
  $('btnExport').addEventListener('click', exportCsv);
  $('btnExport2').addEventListener('click', exportCsv);
  $('csvFileInput').addEventListener('change', (event) => importCsvFile(event.target.files?.[0]));
  $('searchInput').addEventListener('input', renderCredentials);
  $('btnLockApp').addEventListener('click', lockApp);
  $('credentialForm').addEventListener('submit', saveCredential);
  $('credentialDialog').addEventListener('close', () => {
    if (pendingCaptureId) { const id = pendingCaptureId; pendingCaptureId = null; clearPendingCapture(id); }
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'localVault:pendingCaptureQueued') handlePendingCapture().catch(() => {});
  });
  $('btnCloseCredential').addEventListener('click', () => cancelCredentialDialog());
  $('btnCancelCredential').addEventListener('click', () => cancelCredentialDialog());
  $('btnTogglePassword').addEventListener('click', () => {
    const input = $('fieldPassword');
    input.type = input.type === 'password' ? 'text' : 'password';
    $('btnTogglePassword').textContent = input.type === 'password' ? 'Show' : 'Hide';
  });
  $('btnGeneratePassword').addEventListener('click', () => {
    $('fieldPassword').value = VaultCore.generatePassword();
    $('fieldPassword').type = 'text';
    $('btnTogglePassword').textContent = 'Hide';
  });
  $('btnChangeMaster').addEventListener('click', () => {
    setMessage('masterMessage', '');
    $('newMasterPassword').value = '';
    $('confirmMasterPassword').value = '';
    $('masterDialog').showModal();
  });
  $('btnCloseMaster').addEventListener('click', () => $('masterDialog').close());
  $('btnCancelMaster').addEventListener('click', () => $('masterDialog').close());
  $('masterForm').addEventListener('submit', changeMasterPassword);

  ['pointerdown', 'keydown', 'input', 'click'].forEach((eventName) => {
    document.addEventListener(eventName, () => {
      if (!sessionPassword) return;
      resetLockTimer();
      chrome.runtime.sendMessage({ type: 'localVault:touchSession' }).catch(() => {});
    }, { passive: true });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && sessionPassword) {
      resetLockTimer();
      chrome.runtime.sendMessage({ type: 'localVault:touchSession' }).catch(() => {});
    }
  });
  window.addEventListener('pagehide', () => { clearTimeout(lockTimer); });

  document.addEventListener('DOMContentLoaded', () => {
    initialize().catch((error) => {
      hide('setupScreen');
      hide('unlockScreen', false);
      setMessage('unlockMessage', error.message || 'Local Vault could not start.');
    });
  });
})();
