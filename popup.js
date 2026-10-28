(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let activeTab = null;
  let currentSite = '';
  let sessionCredentials = [];

  const stateIds = ['setupState', 'lockedState', 'unlockedState'];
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
      empty.textContent = 'No saved logins for this site yet. Save one from the in-page prompt after signing in, or use Manage passwords to add it.';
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
  $('btnLock').addEventListener('click', lock);
  document.addEventListener('DOMContentLoaded', () => {
    initialize().catch((error) => {
      showState('lockedState');
      message('unlockMessage', error.message || 'Local Vault could not start.');
    });
  });
})();
