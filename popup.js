(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let activeTab = null;
  let currentSite = '';
  let sessionCredentials = [];
  let editingCredentialId = null;
  let masterConfirmVisible = false;

  const stateIds = ['setupState', 'lockedState', 'unlockedState', 'credentialEditorState'];
  function showState(id) {
    stateIds.forEach((stateId) => $(stateId).classList.toggle('hidden', stateId !== id));
    if (id === 'credentialEditorState') {
      const main = document.querySelector('main');
      if (main) main.scrollTop = 0;
    }
  }
  function message(id, text, success = false) {
    const element = $(id);
    element.textContent = text || '';
    element.classList.toggle('success', Boolean(text && success));
  }
  function openManager() {
    chrome.runtime.openOptionsPage();
  }

  async function publishSessionVault(credentials) {
    if (!Array.isArray(credentials)) throw new Error('Unlock the vault before enabling autofill.');
    let published;
    try {
      published = await chrome.runtime.sendMessage({
        type: 'localVault:setSession', credentials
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
        sessionCredentials = Array.isArray(status.credentials) ? status.credentials : [];
        showState('unlockedState');
        renderCredentials();
        return;
      }
    } catch { /* No active session; use the normal unlock flow. */ }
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
    const sourceCredentials = sessionCredentials || [];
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
      empty.textContent = 'No saved logins for this site yet. Use Save from page or Add login above to create one.';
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
      const headActions = document.createElement('div');
      headActions.className = 'credential-head-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'credential-edit-button';
      edit.textContent = 'Edit';
      edit.title = 'Edit this saved login';
      edit.addEventListener('click', () => editCredential(credential));
      const count = document.createElement('span');
      count.textContent = '●';
      count.className = 'indicator-dot';
      count.setAttribute('aria-hidden', 'true');
      headActions.append(edit, count);
      head.append(identity, headActions);
      item.append(head);

      const actions = document.createElement('div');
      actions.className = 'credential-actions-row';

      const fill = document.createElement('button');
      fill.className = 'fill-button';
      fill.type = 'button';
      fill.textContent = 'Fill credentials';
      fill.addEventListener('click', () => fillCredential(credential, fill));
      actions.append(fill);

      // A browser-owned Basic Auth challenge has no page fields to fill. This
      // one-shot action supplies the selected credentials to that challenge
      // during reload, even when persistent automatic answering is disabled.
      const retry = document.createElement('button');
      retry.className = 'fill-button basic-auth-once';
      retry.type = 'button';
      retry.textContent = 'Fill & reload';
      retry.addEventListener('click', () => retryBasicAuth(credential, retry));
      actions.append(retry);
      item.append(actions);
      list.append(item);
    });
  }

  function showEditorMessage(text, success = false) {
    const element = $('popupEditorMessage');
    element.textContent = text || '';
    element.classList.toggle('success', Boolean(text && success));
  }

  function clearCredentialEditor() {
    $('popupCredentialForm').reset();
    $('popupEditorMasterPassword').value = '';
    $('popupMasterConfirmBlock').classList.add('hidden');
    $('btnSavePopupCredential').textContent = 'Save login';
    masterConfirmVisible = false;
    editingCredentialId = null;
    showEditorMessage('');
  }

  function openCredentialEditor(existing = null, candidate = null, hint = '') {
    editingCredentialId = existing?.id || null;
    $('popupEditorTitle').textContent = existing ? 'Edit login' : 'Add login';
    $('popupCredentialSite').value = candidate?.site || existing?.site || currentSite;
    $('popupCredentialTitle').value = candidate?.title || existing?.title || candidate?.site || existing?.site || currentSite;
    $('popupCredentialUsername').value = candidate?.username || existing?.username || '';
    $('popupCredentialPassword').value = candidate?.password || existing?.password || '';
    $('popupCredentialNotes').value = existing?.notes || '';
    $('popupCredentialAutoBasicAuth').checked = (existing?.autoBasicAuth === true);
    $('btnSavePopupCredential').textContent = existing ? 'Save changes' : 'Save login';
    $('popupEditorMasterPassword').value = '';
    $('popupMasterConfirmBlock').classList.add('hidden');
    masterConfirmVisible = false;
    showEditorMessage(hint);
    showState('credentialEditorState');
    $('popupCredentialSite').focus();
  }

  function closeCredentialEditor() {
    clearCredentialEditor();
    showState('unlockedState');
    renderCredentials();
  }

  async function editCredential(metadata) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'localVault:getSessionCredentialForExtension',
        credentialId: metadata.id, site: metadata.site
      });
      if (!response?.ok || !response.credential) {
        throw new Error(response?.reason === 'locked' ? 'The vault session expired. Unlock it again.' : 'Could not load this saved login.');
      }
      openCredentialEditor(response.credential);
    } catch (error) {
      message('popupMessage', error.message || 'Could not open this login for editing.');
    }
  }

  async function addLogin() {
    if (!currentSite) {
      message('popupMessage', 'Open a normal HTTP or HTTPS website before adding a login.');
      return;
    }
    openCredentialEditor(null, { site: currentSite, title: currentSite });
  }

  async function saveFromPage(button) {
    if (!activeTab?.id || !currentSite) {
      message('popupMessage', 'Open a normal website before using Save from page.');
      return;
    }
    setButtonBusy(button, true, 'Reading form…');
    message('popupMessage', '');
    try {
      let results;
      const captureFunction = () => {
        const visible = (element) => Boolean(element && element.getClientRects().length &&
          getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).display !== 'none');
        const hints = (element) => `${element.autocomplete || ''} ${element.name || ''} ${element.id || ''} ${element.type || ''} ${element.placeholder || ''} ${element.getAttribute('aria-label') || ''}`.toLowerCase();
        const passwordFields = [...document.querySelectorAll('input[type="password"]')]
          .filter((field) => visible(field) && !field.disabled && !field.readOnly);
        passwordFields.sort((a, b) => {
          const av = Boolean(a.value) && !/confirm|repeat|verify|retype/.test(hints(a));
          const bv = Boolean(b.value) && !/confirm|repeat|verify|retype/.test(hints(b));
          return Number(bv) - Number(av);
        });
        const passwordField = passwordFields.find((field) => field.value) || null;
        if (!passwordField || !passwordField.value) return null;
        const root = passwordField.closest('form') || document;
        const candidates = [...root.querySelectorAll('input:not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"])')]
          .filter((field) => visible(field) && !field.disabled && !field.readOnly);
        candidates.sort((a, b) => {
          const rank = (field) => {
            const hint = hints(field);
            if (/username|user.?name|login|email|identifier|account|mobile|phone/.test(hint)) return 0;
            if (field.type === 'email' || field.type === 'tel') return 1;
            if (field.type === 'text') return 2;
            return 3;
          };
          return rank(a) - rank(b);
        });
        const usernameField = candidates.find((field) => field.value && /username|user.?name|login|email|identifier|account|mobile|phone/.test(hints(field))) ||
          candidates.find((field) => field.value) || candidates[0] || null;
        return {
          site: location.host.toLowerCase(),
          title: (document.title || location.hostname || location.host).slice(0, 160),
          username: String(usernameField?.value || '').slice(0, 1024),
          password: String(passwordField.value).slice(0, 4096)
        };
      };
      try {
        results = await chrome.scripting.executeScript({ target: { tabId: activeTab.id, allFrames: true }, func: captureFunction });
      } catch {
        results = await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, func: captureFunction });
      }
      const candidate = (results || []).map((result) => result?.result).find((value) => value && value.site && value.password);
      if (!candidate) {
        throw new Error('No filled HTML password field was found. If this is Chrome’s native Basic Auth dialog, use Add login to enter the credentials manually.');
      }

      let existing = null;
      let hint = 'Review the captured details, then save to add this login.';
      const status = await chrome.runtime.sendMessage({ type: 'localVault:getSessionStatus', site: candidate.site });
      if (status?.ok && status.unlocked && candidate.username) {
        const matches = (status.credentials || []).filter((item) => item.site === candidate.site && item.username === candidate.username);
        if (matches.length === 1) {
          const found = await chrome.runtime.sendMessage({
            type: 'localVault:getSessionCredentialForExtension', credentialId: matches[0].id, site: candidate.site
          });
          if (found?.ok) {
            existing = found.credential;
            hint = 'A saved login matches this site and username. Save changes to update its password.';
          }
        } else if (matches.length > 1) {
          hint = 'Several saved logins use this site and username. This will create a separate entry unless you choose an existing login from the list.';
        }
      }
      openCredentialEditor(existing, candidate, hint);
    } catch (error) {
      message('popupMessage', error.message || 'Could not read login fields from this page.');
    } finally {
      setButtonBusy(button, false);
    }
  }

  async function saveCredentialEditor(event) {
    event.preventDefault();
    if (!$('popupCredentialSite').value.trim()) {
      showEditorMessage('Enter the domain or IP:port for this login.');
      $('popupCredentialSite').focus();
      return;
    }
    if (!$('popupCredentialPassword').value) {
      showEditorMessage('Enter a password for this login.');
      $('popupCredentialPassword').focus();
      return;
    }
    const masterBlock = $('popupMasterConfirmBlock');
    const masterPassword = $('popupEditorMasterPassword').value;
    if (!masterConfirmVisible) {
      masterConfirmVisible = true;
      masterBlock.classList.remove('hidden');
      $('btnSavePopupCredential').textContent = editingCredentialId ? 'Confirm & save changes' : 'Confirm & save login';
      showEditorMessage('Enter your master password to encrypt and save these changes.');
      $('popupEditorMasterPassword').focus();
      return;
    }
    if (!masterPassword) {
      showEditorMessage('Enter your master password to save this login.');
      $('popupEditorMasterPassword').focus();
      return;
    }
    const button = $('btnSavePopupCredential');
    setButtonBusy(button, true, 'Encrypting…');
    showEditorMessage('');
    try {
      const credential = {
        site: $('popupCredentialSite').value,
        title: $('popupCredentialTitle').value,
        username: $('popupCredentialUsername').value,
        password: $('popupCredentialPassword').value,
        notes: $('popupCredentialNotes').value,
        autoBasicAuth: $('popupCredentialAutoBasicAuth').checked
      };
      const response = await chrome.runtime.sendMessage({
        type: 'localVault:saveCredentialFromPopup',
        masterPassword,
        editingId: editingCredentialId || '',
        credential
      });
      if (!response?.ok) {
        if (response?.reason === 'unlock-failed') throw new Error('Master password was not accepted. Check it and try again.');
        if (response?.reason === 'credential-not-found') throw new Error('This login no longer exists. Close the editor and reopen it.');
        if (response?.reason === 'vault-changed') throw new Error('The vault changed while saving. Review this login before retrying.');
        if (response?.reason === 'field-too-long') throw new Error('One or more fields exceed the allowed length.');
        throw new Error(response?.message || 'Could not save the login. Try again.');
      }
      $('popupEditorMasterPassword').value = '';
      clearCredentialEditor();
      const status = await chrome.runtime.sendMessage({ type: 'localVault:getSessionStatus', site: currentSite });
      sessionCredentials = status?.ok && status.unlocked && Array.isArray(status.credentials) ? status.credentials : [];
      showState('unlockedState');
      renderCredentials();
      message('popupMessage', response.action === 'updated' ? 'Login updated and encrypted.' : 'Login added and encrypted.', true);
      if (activeTab?.id) {
        try { await chrome.tabs.sendMessage(activeTab.id, { type: 'localVault:sessionChanged' }); } catch { /* No content script may be present. */ }
      }
    } catch (error) {
      showEditorMessage(error.message || 'Could not save this login.');
      if (error.message?.includes('Master password was not accepted')) $('popupEditorMasterPassword').focus();
    } finally {
      setButtonBusy(button, false);
    }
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
    if (button.disabled) return;
    const password = $('masterPassword').value;
    message('unlockMessage', '');
    setButtonBusy(button, true, 'Unlocking…');
    try {
      const unlockedVault = await VaultCore.unlockVault(password);
      await publishSessionVault(unlockedVault.credentials);
      sessionCredentials = unlockedVault.credentials.map((item) => ({
        id: item.id, site: item.site, title: item.title, username: item.username,
        authType: item.authType === 'basic' ? 'basic' : 'form',
        autoBasicAuth: item.autoBasicAuth === true, updatedAt: item.updatedAt || ''
      }));
      $('masterPassword').value = '';
      renderCredentials();
      showState('unlockedState');
    } catch (error) {
      message('unlockMessage', error.message || 'Could not unlock the vault.');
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
              return { ok: false, reason: 'No HTML login fields were found. If Chrome is showing a native Basic Auth dialog, use “Fill & reload” to answer its authentication challenge.' };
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
        message('popupMessage', 'Email/username filled. Continue to the next step, then click “Fill credentials” again for the password.', true);
      } else if (result?.ok) {
        message('popupMessage', 'Credentials filled. Review them before signing in.', true);
      } else {
        message('popupMessage', result?.reason || 'No HTML login fields were found. If Chrome is showing its native Basic Auth dialog, use “Fill & reload”.');
      }
    } catch {
      message('popupMessage', 'Chrome could not access HTML login fields on this page. If this is a browser Basic Auth dialog, use “Fill & reload”. Ordinary HTTP and HTTPS website forms are supported.');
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
  $('masterPassword').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    const button = $('btnUnlock');
    if (!event.repeat && !button.disabled) $('unlockForm').requestSubmit(button);
  });
  $('btnLock').addEventListener('click', lock);
  $('btnSaveFromPage').addEventListener('click', () => saveFromPage($('btnSaveFromPage')));
  $('btnAddLogin').addEventListener('click', addLogin);
  $('btnCancelCredentialEditor').addEventListener('click', closeCredentialEditor);
  $('btnCancelCredentialEditorTop').addEventListener('click', closeCredentialEditor);
  $('popupCredentialForm').addEventListener('submit', saveCredentialEditor);
  $('btnPopupGeneratePassword').addEventListener('click', () => {
    $('popupCredentialPassword').value = VaultCore.generatePassword(22);
    $('popupCredentialPassword').focus();
  });
  document.addEventListener('DOMContentLoaded', () => {
    initialize().catch((error) => {
      showState('lockedState');
      message('unlockMessage', error.message || 'Local Vault could not start.');
    });
  });
})();
