(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let activeTab = null;
  let currentSite = '';
  let masterPassword = '';
  let vault = null;
  let sessionOnly = false;
  let sessionCredentials = [];

  const stateIds = ['setupState', 'lockedState', 'unlockedState', 'saveFormState'];
  function showState(id) {
    stateIds.forEach((stateId) => $(stateId).classList.toggle('hidden', stateId !== id));
  }
  function message(id, text, success = false) {
    const element = $(id);
    element.textContent = text || '';
    element.classList.toggle('success', Boolean(text && success));
  }
  function openManager() {
    chrome.runtime.openOptionsPage();
  }

  async function publishSessionVault() {
    if (!vault) throw new Error('Unlock the vault before enabling autofill.');
    let published;
    try {
      published = await chrome.runtime.sendMessage({
        type: 'localVault:setSession', credentials: vault.credentials
      });
    } catch {
      throw new Error('Local Vault could not connect to its background service. Reload the extension and try again.');
    }
    if (!published?.ok) {
      throw new Error(`Local Vault could not activate autofill (${published?.reason || 'background-service-error'}).`);
    }
    let verified;
    try {
      verified = await chrome.runtime.sendMessage({ type: 'localVault:touchSession' });
    } catch {
      throw new Error('Local Vault saved the vault, but could not verify the autofill session. Reload the extension and try again.');
    }
    if (!verified?.ok) {
      throw new Error('The autofill session is not active. Please unlock the vault again.');
    }

    // runtime.sendMessage targets extension contexts, not the active tab's content scripts.
    // Use tabs.sendMessage so an open inline picker refreshes as soon as the session changes.
    if (activeTab?.id) {
      try {
        await chrome.tabs.sendMessage(activeTab.id, { type: 'localVault:sessionChanged' });
      } catch {
        // No content script may be injected yet (for example on a newly opened tab).
        // The next field focus will request matches normally.
      }
    }
  }

  async function clearSessionVault() {
    try { await chrome.runtime.sendMessage({ type: 'localVault:lockSession' }); } catch { /* Ignore if the worker is unavailable. */ }
  }
  function setButtonBusy(button, busy, busyText = 'Working…') {
    if (busy) {
      button.dataset.originalText = button.textContent;
      button.textContent = busyText;
      button.disabled = true;
    } else {
      button.textContent = button.dataset.originalText || button.textContent;
      button.disabled = false;
    }
  }
  function getSiteFromTab(tab) {
    try {
      const url = new URL(tab?.url || '');
      if (!['http:', 'https:'].includes(url.protocol)) return '';
      return url.host.toLowerCase();
    } catch {
      return '';
    }
  }

  async function initialize() {
    await VaultCore.restrictStorageAccess();
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs[0] || null;
    currentSite = getSiteFromTab(activeTab);
    $('currentSiteBadge').textContent = currentSite || 'This browser page cannot be autofilled';
    $('siteName').textContent = currentSite || 'Unsupported browser page';

    if (!(await VaultCore.hasVault())) {
      showState('setupState');
      return;
    }
    // The action popup is destroyed when a browser-owned Basic Auth dialog takes focus.
    // Resume its view from the in-memory extension session instead of demanding the master password again.
    try {
      const status = await chrome.runtime.sendMessage({ type: 'localVault:getSessionStatus', site: currentSite });
      if (status?.ok && status.unlocked) {
        sessionOnly = true;
        $('btnSavePage').disabled = false;
        $('btnManualAdd').disabled = false;
        $('btnSavePage').title = '';
        $('btnManualAdd').title = '';
        sessionCredentials = Array.isArray(status.credentials) ? status.credentials : [];
        vault = null;
        showState('unlockedState');
        renderCredentials();
        return;
      }
    } catch { /* No active session; use the normal unlock flow. */ }
    sessionOnly = false;
    $('btnSavePage').disabled = false;
    $('btnManualAdd').disabled = false;
    $('btnSavePage').title = '';
    $('btnManualAdd').title = '';
    sessionCredentials = [];
    showState('lockedState');
    $('masterPassword').focus();
    if (!currentSite) {
      $('currentSiteBadge').textContent = 'Open a normal http:// or https:// website to use autofill.';
    }
  }

  function renderCredentials() {
    const list = $('credentialList');
    list.replaceChildren();
    const sourceCredentials = vault?.credentials || sessionCredentials || [];
    const siteEntries = sourceCredentials.filter((item) => item.site === currentSite)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

    if (!currentSite) {
      const empty = document.createElement('div');
      empty.className = 'no-credentials';
      empty.textContent = 'Open an ordinary website to use autofill. Browser settings and extension pages are restricted.';
      list.append(empty);
      return;
    }

    if (!siteEntries.length) {
      const empty = document.createElement('div');
      empty.className = 'no-credentials';
      empty.textContent = 'No saved logins for this site yet. Use Add login to save credentials for this endpoint.';
      list.append(empty);
      return;
    }

    siteEntries.forEach((credential) => {
      const item = document.createElement('article');
      item.className = 'credential-item';
      const head = document.createElement('div');
      head.className = 'credential-item-head';
      const identity = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'credential-label';
      title.textContent = credential.title || credential.username || 'Saved login';
      const username = document.createElement('div');
      username.className = 'credential-username';
      username.textContent = credential.username || 'No username saved';
      identity.append(title, username);
      if (credential.autoBasicAuth) {
        const kind = document.createElement('div');
        kind.className = 'auth-kind';
        kind.textContent = 'Automatic Basic Auth enabled';
        identity.append(kind);
      }
      const count = document.createElement('span');
      count.textContent = '●';
      count.className = 'indicator-dot';
      count.setAttribute('aria-hidden', 'true');
      head.append(identity, count);
      item.append(head);

      const fill = document.createElement('button');
      fill.className = 'fill-button';
      fill.type = 'button';
      fill.textContent = 'Fill website login';
      fill.addEventListener('click', () => fillCredential(credential, fill));
      item.append(fill);

      // The native HTTP Basic Auth dialog is browser-owned. This one-shot action
      // answers the next matching challenge with this explicitly selected account,
      // even when persistent automatic Basic Auth is switched off.
      const retry = document.createElement('button');
      retry.className = 'fill-button basic-auth-once';
      retry.type = 'button';
      retry.textContent = 'Authenticate once & reload';
      retry.addEventListener('click', () => retryBasicAuth(credential, retry));
      item.append(retry);
      list.append(item);
    });
  }

  async function retryBasicAuth(credential, button) {
    if (!activeTab?.id || credential?.site !== currentSite) {
      message('popupMessage', 'The current site no longer matches this login.');
      return;
    }
    setButtonBusy(button, true, 'Preparing login…');
    message('popupMessage', '');
    try {
      const armed = await chrome.runtime.sendMessage({
        type: 'localVault:armOneShotBasicAuth', credentialId: credential.id,
        site: currentSite, tabId: activeTab.id
      });
      if (!armed?.ok) throw new Error(armed?.reason === 'locked'
        ? 'The vault session expired. Unlock Local Vault and try again.'
        : 'Could not prepare a one-time Basic Auth login for this tab.');
      await chrome.tabs.reload(activeTab.id);
      window.close();
    } catch (error) {
      try { await chrome.runtime.sendMessage({ type: 'localVault:clearOneShotBasicAuth' }); } catch { /* Expiry is a final guard. */ }
      message('popupMessage', error.message || 'Could not retry this login.');
      setButtonBusy(button, false);
    }
  }

  async function unlock(event) {
    event.preventDefault();
    const button = $('btnUnlock');
    const password = $('masterPassword').value;
    message('unlockMessage', '');
    setButtonBusy(button, true, 'Unlocking…');
    try {
      vault = await VaultCore.unlockVault(password);
      masterPassword = password;
      sessionOnly = false;
      $('btnSavePage').disabled = false;
      $('btnManualAdd').disabled = false;
      $('btnSavePage').title = '';
      $('btnManualAdd').title = '';
      sessionCredentials = [];
        await publishSessionVault();
      $('masterPassword').value = '';
      renderCredentials();
      showState('unlockedState');
    } catch (error) {
      masterPassword = '';
      vault = null;
      message('unlockMessage', error.message || 'Could not unlock the vault.');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function getPageFormData() {
    if (!activeTab?.id || !currentSite) throw new Error('Open a normal website first.');
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        func: () => {
          const visible = (element) => Boolean(element && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
          const passwordFields = [...document.querySelectorAll('input[type="password"]')]
            .filter((field) => visible(field) && !field.disabled && !field.readOnly);
          const passwordField = passwordFields.find((field) => field.value) || passwordFields[0];
          if (!passwordField) return null;
          const form = passwordField.closest('form') || document;
          const fields = [...form.querySelectorAll('input:not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"])')]
            .filter((field) => visible(field) && !field.disabled && !field.readOnly);
          const ranked = fields.sort((a, b) => {
            const score = (field) => {
              const hints = `${field.autocomplete || ''} ${field.name || ''} ${field.id || ''} ${field.type || ''}`.toLowerCase();
              if (/username|user.?id|login|email|mobile|phone|telephone|msisdn|account|identifier/.test(hints)) return 0;
              if (field.type === 'email' || field.type === 'tel') return 1;
              if (field.type === 'text' || field.type === 'number') return 2;
              return 3;
            };
            return score(a) - score(b);
          });
          return {
            title: document.title || '',
            username: ranked[0]?.value || '',
            password: passwordField.value || ''
          };
        }
      });
    } catch {
      throw new Error('This page does not allow form access. Navigate to its login page and try again.');
    }
    if (chrome.runtime.lastError) throw new Error('This page does not allow form access.');
    const result = results?.[0]?.result;
    if (!result) throw new Error('No password field was found. Enter a password on the page first, or add the login manually.');
    return result;
  }

  async function saveFromPage() {
    const button = $('btnSavePage');
    message('popupMessage', '');
    setButtonBusy(button, true, 'Reading form…');
    try {
      const result = await getPageFormData();
      openCredentialForm({ site: currentSite, title: result.title, username: result.username, password: result.password, notes: '' });
      if (!result.password) message('saveMessage', 'No password is filled in yet. Enter it before saving.');
    } catch (error) {
      message('popupMessage', error.message || 'Could not read the page form.');
    } finally {
      setButtonBusy(button, false);
    }
  }

  function openCredentialForm(values = {}) {
    $('credentialTitle').value = values.title || '';
    $('credentialSite').value = values.site || currentSite || '';
    $('credentialUsername').value = values.username || '';
    $('credentialPassword').value = values.password || '';
    $('credentialNotes').value = values.notes || '';
    $('credentialAutoBasicAuth').checked = values.autoBasicAuth === true;
    $('credentialPassword').type = 'password';
    $('btnGenerate').textContent = 'Generate strong password';
    $('saveMasterPassword').value = '';
    $('saveMasterPasswordWrap').classList.toggle('hidden', Boolean(vault));
    updateSaveActionLabel();
    message('saveMessage', '');
    showState('saveFormState');
    $('credentialTitle').focus();
  }

  function getFormMatches(credentials = vault?.credentials || sessionCredentials || []) {
    let site = '';
    try { site = VaultCore.normalizeSite($('credentialSite').value); } catch { return []; }
    const username = $('credentialUsername').value.trim();
    if (!username) return [];
    return credentials.filter((entry) => entry.site === site && entry.username === username);
  }

  function updateSaveActionLabel() {
    const submit = $('btnCommitCredential');
    if (!submit) return;
    const matches = getFormMatches();
    submit.textContent = matches.length === 1 ? 'Update login' : matches.length > 1 ? 'Save as new login' : 'Save login';
  }

  async function saveCredential(event) {
    event.preventDefault();
    const button = $('btnCommitCredential');
    message('saveMessage', '');
    setButtonBusy(button, true, 'Saving…');
    try {
      let workingVault = vault;
      let workingMasterPassword = masterPassword;
      if (!workingVault) {
        workingMasterPassword = $('saveMasterPassword').value;
        if (!workingMasterPassword) throw new Error('Enter your master password to encrypt this login.');
        try { workingVault = await VaultCore.unlockVault(workingMasterPassword); }
        catch { throw new Error('Master password is incorrect, or the vault could not be decrypted.'); }
      }
      const site = VaultCore.normalizeSite($('credentialSite').value);
      const username = $('credentialUsername').value.trim();
      const password = $('credentialPassword').value;
      if (!password) throw new Error('Enter a password before saving.');
      const matches = username
        ? workingVault.credentials.filter((entry) => entry.site === site && entry.username === username)
        : [];
      if (matches.length > 1) {
        const credential = VaultCore.makeCredential({
          title: $('credentialTitle').value, site, username, password,
          notes: $('credentialNotes').value, authType: 'form',
          autoBasicAuth: $('credentialAutoBasicAuth').checked
        });
        workingVault.credentials.unshift(credential);
      } else if (matches.length === 1) {
        const existing = matches[0];
        const updated = VaultCore.makeCredential({
          id: existing.id, createdAt: existing.createdAt,
          title: $('credentialTitle').value || existing.title, site, username, password,
          notes: $('credentialNotes').value || existing.notes || '',
          authType: existing.authType || 'form', autoBasicAuth: $('credentialAutoBasicAuth').checked
        });
        const index = workingVault.credentials.findIndex((entry) => entry.id === existing.id);
        workingVault.credentials[index] = updated;
      } else {
        workingVault.credentials.unshift(VaultCore.makeCredential({
          title: $('credentialTitle').value, site, username, password,
          notes: $('credentialNotes').value, authType: 'form',
          autoBasicAuth: $('credentialAutoBasicAuth').checked
        }));
      }
      await VaultCore.saveVault(workingMasterPassword, workingVault);
      vault = workingVault;
      masterPassword = workingMasterPassword;
      sessionOnly = false;
      sessionCredentials = [];
      $('saveMasterPassword').value = '';
      $('credentialPassword').value = '';
      $('saveMasterPasswordWrap').classList.add('hidden');
      $('btnSavePage').disabled = false;
      $('btnManualAdd').disabled = false;
      await publishSessionVault();
      message('popupMessage', matches.length === 1 ? 'Login updated securely.' : 'Login saved securely.', true);
      renderCredentials();
      showState('unlockedState');
    } catch (error) {
      message('saveMessage', error.message || 'Could not save this login.');
    } finally {
      setButtonBusy(button, false);
      updateSaveActionLabel();
    }
  }

  async function fillCredential(credential, button) {
    if (!activeTab?.id || !currentSite) {
      message('popupMessage', 'Open a normal website to autofill.');
      return;
    }
    if (credential.site !== currentSite) {
      message('popupMessage', 'This login is for a different site.');
      return;
    }
    setButtonBusy(button, true, 'Filling…');
    message('popupMessage', '');
    try {
      let selectedCredential = credential;
      if (typeof selectedCredential.password !== 'string') {
        const selected = await chrome.runtime.sendMessage({
          type: 'localVault:getSessionCredentialForExtension', credentialId: credential.id, site: currentSite
        });
        if (!selected?.ok || typeof selected.credential?.password !== 'string') {
          throw new Error('The vault session expired. Unlock Local Vault again.');
        }
        selectedCredential = selected.credential;
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: activeTab.id },
        args: [selectedCredential.username, selectedCredential.password],
        func: (usernameValue, passwordValue) => {
          const visible = (element) => Boolean(element && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
          const passwordFields = [...document.querySelectorAll('input[type="password"]')]
            .filter((field) => visible(field) && !field.disabled && !field.readOnly);
          const passwordField = passwordFields.find((field) => !field.value) || passwordFields[0] || null;
          // Many identity providers use a two-step sign-in: email first, password on the next screen.
          // Search the whole document when no password input is present, because the next step may not
          // use a <form> element around its identifier field.
          const form = passwordField?.closest('form') || document;
          const candidates = [...form.querySelectorAll('input:not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"])')]
            .filter((field) => visible(field) && !field.disabled && !field.readOnly);
          const hintsFor = (field) => `${field.autocomplete || ''} ${field.name || ''} ${field.id || ''} ${field.type || ''} ${field.placeholder || ''} ${field.getAttribute('aria-label') || ''}`.toLowerCase();
          const score = (field) => {
            const hints = hintsFor(field);
            if (/username|user-name|login|email|identifier/.test(hints)) return 0;
            if (field.type === 'email') return 1;
            if (field.type === 'text') return 2;
            return 3;
          };
          candidates.sort((a, b) => score(a) - score(b));
          const setNativeValue = (field, value) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(field, value); else field.value = value;
            field.dispatchEvent(new Event('input', { bubbles: true }));
            field.dispatchEvent(new Event('change', { bubbles: true }));
          };
          if (!passwordField) {
            const identityField = candidates.find((field) => /username|user-name|login|email|identifier/.test(hintsFor(field)) || field.type === 'email');
            if (!identityField) {
              return { ok: false, reason: 'No visible password or email/username field was found. Continue to the password step or add the login manually.' };
            }
            if (!usernameValue) {
              return { ok: false, reason: 'This appears to be the username step, but this saved login has no username. Edit the login and add its email/username.' };
            }
            setNativeValue(identityField, usernameValue);
            return { ok: true, phase: 'username-only' };
          }
          if (usernameValue && candidates[0]) setNativeValue(candidates[0], usernameValue);
          setNativeValue(passwordField, passwordValue);
          return { ok: true, phase: 'password' };
        }
      });
      const result = results?.[0]?.result;
      if (result?.ok && result.phase === 'username-only') {
        message('popupMessage', 'Email/username filled. Continue to the next step, then click “Fill this login” again to fill the password.', true);
      } else if (result?.ok) {
        message('popupMessage', 'Credentials filled. Review them before signing in.', true);
      } else {
        message('popupMessage', result?.reason || 'Could not fill credentials on this page.');
      }
    } catch {
      message('popupMessage', 'This page does not allow autofill. Try a normal website login page.');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function lock() {
    await clearSessionVault();
    if (activeTab?.id) {
      try { await chrome.tabs.sendMessage(activeTab.id, { type: 'localVault:sessionChanged' }); }
      catch { /* The active page may not have a content script. */ }
    }
    masterPassword = '';
    vault = null;
    sessionOnly = false;
    $('btnSavePage').disabled = false;
    $('btnManualAdd').disabled = false;
    $('btnSavePage').title = '';
    $('btnManualAdd').title = '';
    sessionCredentials = [];
    $('masterPassword').value = '';
    message('unlockMessage', '');
    message('popupMessage', '');
    showState('lockedState');
  }


  $('btnManage').addEventListener('click', openManager);
  $('btnOpenManager').addEventListener('click', openManager);
  $('btnCreateVault').addEventListener('click', openManager);
  $('unlockForm').addEventListener('submit', unlock);
  $('btnSavePage').addEventListener('click', saveFromPage);
  $('btnManualAdd').addEventListener('click', () => openCredentialForm({ site: currentSite }));
  $('btnLock').addEventListener('click', lock);
  function cancelCredentialForm() {
    $('saveMasterPassword').value = '';
    $('credentialPassword').value = '';
    $('credentialForm').reset();
    showState('unlockedState');
  }
  $('btnCancelSave').addEventListener('click', cancelCredentialForm);
  $('btnCancelSaveBottom').addEventListener('click', cancelCredentialForm);
  $('credentialForm').addEventListener('submit', saveCredential);
  ['credentialSite', 'credentialUsername'].forEach((id) => $(id).addEventListener('input', updateSaveActionLabel));
  $('btnGenerate').addEventListener('click', () => {
    $('credentialPassword').value = VaultCore.generatePassword();
    $('credentialPassword').type = 'text';
    $('btnGenerate').textContent = 'Generate again';
  });

  document.addEventListener('DOMContentLoaded', () => {
    initialize().catch((error) => {
      showState('lockedState');
      message('unlockMessage', error.message || 'Local Vault could not start.');
    });
  });
})();
