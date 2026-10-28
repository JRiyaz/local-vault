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
        $('btnSavePage').disabled = true;
        $('btnManualAdd').disabled = true;
        $('btnSavePage').title = 'Open Manage passwords and unlock there to edit the vault.';
        $('btnManualAdd').title = 'Open Manage passwords and unlock there to edit the vault.';
        sessionCredentials = Array.isArray(status.credentials) ? status.credentials : [];
        vault = null;
        showState('unlockedState');
        $('sessionResumedNotice').classList.remove('hidden');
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
    $('sessionResumedNotice').classList.add('hidden');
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
      empty.textContent = 'No saved logins for this site yet. Save a filled login form or add one manually.';
      list.append(empty);
      return;
    }

    const activeProtocol = (() => { try { return new URL(activeTab?.url || '').protocol; } catch { return ''; } })();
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
        kind.textContent = `Automatic Basic Auth enabled${activeProtocol === 'http:' && credential.allowInsecureHttpBasicAuth ? ' · HTTP is unencrypted' : ''}`;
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

      const copyRow = document.createElement('div');
      copyRow.className = 'popup-actions';
      const copyUser = document.createElement('button');
      copyUser.className = 'btn btn-plain';
      copyUser.type = 'button';
      copyUser.textContent = 'Copy username';
      copyUser.addEventListener('click', () => copyCredentialValue(credential.username, 'Username'));
      const copyPass = document.createElement('button');
      copyPass.className = 'btn btn-plain';
      copyPass.type = 'button';
      copyPass.textContent = 'Copy password';
      copyPass.addEventListener('click', async () => {
        const full = await getFullCredential(credential);
        if (full?.password) copyCredentialValue(full.password, 'Password');
        else message('popupMessage', 'Could not retrieve this password. Unlock the vault again.');
      });
      copyRow.append(copyUser, copyPass);
      item.append(copyRow);

      if (credential.autoBasicAuth) {
        const autoBasicCount = siteEntries.filter((entry) => entry.autoBasicAuth === true).length;
        const httpBlocked = activeProtocol === 'http:' && credential.allowInsecureHttpBasicAuth !== true;
        if (autoBasicCount > 1) {
          const warning = document.createElement('div');
          warning.className = 'auth-warning';
          warning.textContent = 'Several credentials are enabled for automatic Basic Auth on this host:port. Local Vault will not guess which one to send.';
          item.append(warning);
        } else {
          const retry = document.createElement('button');
          retry.className = 'fill-button';
          retry.type = 'button';
          retry.textContent = httpBlocked ? 'HTTP Basic Auth blocked by setting' : 'Retry automatic Basic Auth';
          retry.disabled = httpBlocked;
          retry.addEventListener('click', () => retryBasicAuth(credential, retry, autoBasicCount));
          item.append(retry);
        }
      } else {
        const note = document.createElement('div');
        note.className = 'auth-warning';
        note.textContent = 'For browser-native Basic Auth dialogs, extensions cannot prefill the dialog fields. Copy the username and password above and paste them into the dialog. You can separately enable automatic Basic Auth in Manage passwords; that signs in without showing the dialog.';
        item.append(note);
      }
      list.append(item);
    });
  }

  async function getFullCredential(credential) {
    if (typeof credential.password === 'string') return credential;
    try {
      const selected = await chrome.runtime.sendMessage({
        type: 'localVault:getSessionCredentialForExtension', credentialId: credential.id, site: currentSite
      });
      return selected?.ok && typeof selected.credential?.password === 'string' ? selected.credential : null;
    } catch { return null; }
  }

  async function copyCredentialValue(value, label) {
    if (!value) {
      message('popupMessage', `${label} is empty.`);
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      message('popupMessage', `${label} copied. Paste it into the browser authentication dialog.`, true);
    } catch {
      try {
        const input = document.createElement('textarea');
        input.value = value;
        input.setAttribute('readonly', '');
        input.style.position = 'fixed';
        input.style.opacity = '0';
        document.body.append(input);
        input.select();
        const copied = document.execCommand('copy');
        input.remove();
        message('popupMessage', copied ? `${label} copied. Paste it into the browser authentication dialog.` : `Could not copy ${label.toLowerCase()}.`, copied);
      } catch {
        message('popupMessage', `Could not copy ${label.toLowerCase()}.`);
      }
    }
  }

  async function retryBasicAuth(credential, button, matchingCount) {
    if (!activeTab?.id || credential?.site !== currentSite) {
      message('popupMessage', 'The current site no longer matches this Basic Auth entry.');
      return;
    }
    if (matchingCount !== 1 || credential.autoBasicAuth !== true) {
      message('popupMessage', 'Automatic Basic Auth is not enabled for this credential.');
      return;
    }
    let protocol = '';
    try { protocol = new URL(activeTab.url || '').protocol; } catch { /* invalid URL */ }
    if (protocol === 'http:' && credential.allowInsecureHttpBasicAuth !== true) {
      message('popupMessage', 'HTTP Basic Auth is disabled for this entry. Edit it in Manage passwords and explicitly enable the unsafe HTTP option only if this is a trusted isolated endpoint.');
      return;
    }
    setButtonBusy(button, true, 'Retrying…');
    try {
      // This is explicitly opt-in automatic authentication; it skips the browser-owned dialog.
      await chrome.tabs.reload(activeTab.id);
      window.close();
    } catch {
      message('popupMessage', 'Could not reload this tab. Close the browser authentication dialog and refresh the page.');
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
      $('sessionResumedNotice').classList.add('hidden');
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
    $('credentialAllowInsecureHttpBasicAuth').checked = values.allowInsecureHttpBasicAuth !== false;
    $('credentialPassword').type = 'password';
    $('btnGenerate').textContent = 'Generate';
    message('saveMessage', '');
    showState('saveFormState');
    $('credentialTitle').focus();
  }

  async function saveCredential(event) {
    event.preventDefault();
    const button = $('credentialForm').querySelector('button[type="submit"]');
    message('saveMessage', '');
    setButtonBusy(button, true, 'Saving…');
    try {
      const credential = VaultCore.makeCredential({
        title: $('credentialTitle').value,
        site: $('credentialSite').value,
        username: $('credentialUsername').value,
        password: $('credentialPassword').value,
        notes: $('credentialNotes').value,
        authType: 'form',
        autoBasicAuth: $('credentialAutoBasicAuth').checked,
        allowInsecureHttpBasicAuth: $('credentialAllowInsecureHttpBasicAuth').checked
      });
      vault.credentials.unshift(credential); // Same-site accounts are separate records by design.
      await VaultCore.saveVault(masterPassword, vault);
      await publishSessionVault();
      message('popupMessage', 'Login saved securely.', true);
      renderCredentials();
      showState('unlockedState');
    } catch (error) {
      message('saveMessage', error.message || 'Could not save this login.');
    } finally {
      setButtonBusy(button, false);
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
    $('sessionResumedNotice').classList.add('hidden');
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
  $('btnCancelSave').addEventListener('click', () => showState('unlockedState'));
  $('btnCancelSaveBottom').addEventListener('click', () => showState('unlockedState'));
  $('credentialForm').addEventListener('submit', saveCredential);
  $('btnGenerate').addEventListener('click', () => {
    $('credentialPassword').value = VaultCore.generatePassword();
    $('credentialPassword').type = 'text';
    $('btnGenerate').textContent = 'Generated';
  });

  document.addEventListener('DOMContentLoaded', () => {
    initialize().catch((error) => {
      showState('lockedState');
      message('unlockMessage', error.message || 'Local Vault could not start.');
    });
  });
})();
