/* Local Vault in-page autofill and save prompt. Runs in an isolated content-script world. */
(() => {
  'use strict';

  if (!['http:', 'https:'].includes(location.protocol)) return;
  const SITE = location.host.toLowerCase();
  const IS_TOP_FRAME = window === window.top;
  const HOST_ID = 'local-vault-inline-host';
  let activeField = null;
  let requestSequence = 0;
  let isFilling = false;
  let host;
  let shadow;
  let panel;
  let styles;
  let inputTimer = null;
  let lastObservedUsername = '';
  let activeFrameRouteId = null;
  let activeTopPickerRequestId = null;
  let uiMountRoot = null;
  let uiMountMode = 'viewport';
  let modifiedPositionRoot = null;
  let originalRootPosition = null;

  function isVisible(element) {
    if (!element || !element.getClientRects().length) return false;
    const style = getComputedStyle(element);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
  }

  function fieldHints(field) {
    return `${field.autocomplete || ''} ${field.name || ''} ${field.id || ''} ${field.type || ''} ${field.placeholder || ''} ${field.getAttribute('aria-label') || ''} ${field.getAttribute('data-testid') || ''} ${field.getAttribute('inputmode') || ''}`.toLowerCase();
  }

  function isPotentialLoginField(field) {
    if (!(field instanceof HTMLInputElement) || !isVisible(field) || field.disabled || field.readOnly) return false;
    const type = (field.type || 'text').toLowerCase();
    const hints = fieldHints(field);
    if (type === 'password') return true;
    if (field.autocomplete === 'username' || field.autocomplete === 'email' || field.autocomplete === 'tel') return true;
    if (type === 'email' || type === 'tel') return true;
    if (['text', 'search', 'number'].includes(type)) {
      return /user.?name|user.?id|login|e.?mail|identifier|account|mobile|phone|cell.?phone|telephone|msisdn|customer.?id|member.?id/.test(hints);
    }
    return false;
  }

  function nodeLooksLikeDialog(node) {
    if (!(node instanceof Element)) return false;
    if (node.matches('dialog[open], [role="dialog"], [aria-modal="true"], [data-radix-dialog-content], [data-testid*="dialog" i]')) return true;
    const name = `${node.id || ''} ${typeof node.className === 'string' ? node.className : ''}`.toLowerCase();
    const hasModalName = /(^|[\s_-])(modal|dialog|login-modal|auth-modal|login-dialog|auth-dialog)([\s_-]|$)/.test(name);
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (!isVisible(node) || rect.width < 240 || rect.height < 120) return false;
    // Semantic/class-name detection is preferred. This fallback also supports custom
    // dialogs that use only a positioned, elevated stacking context and no ARIA role.
    const elevatedLayer = ['fixed', 'absolute', 'sticky'].includes(style.position) && style.zIndex !== 'auto';
    return hasModalName || elevatedLayer;
  }

  function findModalRootForField(field) {
    if (!field) return null;
    let node = field.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      if (nodeLooksLikeDialog(node)) return node;
      node = node.parentElement;
    }
    return null;
  }

  function findVisibleModalRoot() {
    const selectors = 'dialog[open], [role="dialog"], [aria-modal="true"], [data-radix-dialog-content], [data-testid*="dialog" i]';
    const candidates = [...document.querySelectorAll(selectors)].filter((node) => {
      if (!isVisible(node)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= 240 && rect.height >= 120;
    });
    if (candidates.length) {
      candidates.sort((a, b) => {
        const za = Number.parseInt(getComputedStyle(a).zIndex, 10) || 0;
        const zb = Number.parseInt(getComputedStyle(b).zIndex, 10) || 0;
        if (za !== zb) return zb - za;
        return (a.getBoundingClientRect().width * a.getBoundingClientRect().height) -
          (b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      });
      return candidates[0];
    }
    // Fallback for custom modal implementations without ARIA semantics.
    const fallback = [...document.querySelectorAll('div, section, main, aside')].filter((node) => {
      if (!nodeLooksLikeDialog(node)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= 240 && rect.height >= 120;
    });
    fallback.sort((a, b) => {
      const za = Number.parseInt(getComputedStyle(a).zIndex, 10) || 0;
      const zb = Number.parseInt(getComputedStyle(b).zIndex, 10) || 0;
      if (za !== zb) return zb - za;
      return (a.getBoundingClientRect().width * a.getBoundingClientRect().height) -
        (b.getBoundingClientRect().width * b.getBoundingClientRect().height);
    });
    return fallback[0] || null;
  }

  function restoreModifiedRootPosition() {
    if (!modifiedPositionRoot || !originalRootPosition) return;
    // Restore only if our temporary value is still present; don't overwrite a site's later change.
    if (modifiedPositionRoot.style.getPropertyValue('position') === 'relative' &&
        modifiedPositionRoot.style.getPropertyPriority('position') === 'important') {
      if (originalRootPosition.value) {
        modifiedPositionRoot.style.setProperty('position', originalRootPosition.value, originalRootPosition.priority);
      } else {
        modifiedPositionRoot.style.removeProperty('position');
      }
    }
    modifiedPositionRoot = null;
    originalRootPosition = null;
  }

  function configureHostPosition(root, mode) {
    host.style.setProperty('position', mode === 'container' ? 'absolute' : 'fixed', 'important');
    host.style.setProperty('left', '0', 'important');
    host.style.setProperty('top', '0', 'important');
    host.style.setProperty('right', 'auto', 'important');
    host.style.setProperty('bottom', 'auto', 'important');
    host.style.setProperty('width', '0', 'important');
    host.style.setProperty('height', '0', 'important');
    host.style.setProperty('overflow', 'visible', 'important');
    host.style.setProperty('z-index', '2147483647', 'important');
    // A site's modal may set pointer-events:none on body. The zero-sized host itself
    // cannot block the page, while its explicit auto value keeps the picker clickable.
    host.style.setProperty('pointer-events', 'auto', 'important');
    if (mode === 'container' && getComputedStyle(root).position === 'static') {
      originalRootPosition = {
        value: root.style.getPropertyValue('position'),
        priority: root.style.getPropertyPriority('position')
      };
      root.style.setProperty('position', 'relative', 'important');
      modifiedPositionRoot = root;
    }
  }

  function ensureUi(field = null, preferModal = false) {
    const modalRoot = findModalRootForField(field) || (preferModal || !field ? findVisibleModalRoot() : null);
    const nextRoot = modalRoot || document.documentElement || document.body;
    const nextMode = modalRoot ? 'container' : 'viewport';
    if (host?.isConnected && uiMountRoot === nextRoot && uiMountMode === nextMode) return;

    if (host?.isConnected) host.remove();
    restoreModifiedRootPosition();
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      // The closed shadow root keeps page CSS and scripts away from the picker UI.
      host.setAttribute('aria-label', 'Local Vault password picker');
      host.style.setProperty('all', 'initial', 'important');
      shadow = host.attachShadow({ mode: 'closed' });
      styles = document.createElement('style');
      styles.textContent = `
        :host { pointer-events: auto !important; }
        .lv-panel { position:absolute; z-index:2147483647; margin:0; inset:auto; pointer-events:auto; width:min(340px,calc(100vw - 24px)); max-height:min(460px,calc(100vh - 24px)); overflow:auto; box-sizing:border-box; border:1px solid #d8e0ec; border-radius:14px; background:#fff; color:#14233a; box-shadow:0 18px 50px rgba(10,25,50,.24); font:13px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; padding:12px; }
        .lv-head { display:flex; align-items:center; gap:9px; margin-bottom:10px; }
        .lv-logo { width:28px;height:28px;border-radius:8px;display:grid;place-items:center;background:#10233f;color:#fff;font-size:15px;font-weight:700;flex-shrink:0; }
        .lv-brand { font-size:14px;font-weight:750;color:#13233b; }
        .lv-sub { font-size:11px;color:#64748b; overflow-wrap:anywhere; }
        .lv-close { margin-left:auto; border:0;background:transparent;color:#64748b;font-size:19px;cursor:pointer;padding:2px 5px;border-radius:6px; }
        .lv-list { display:grid;gap:7px; }
        .lv-entry, .lv-action { appearance:none;width:100%;text-align:left;box-sizing:border-box;border:1px solid #e0e7f0;border-radius:10px;background:#fff;padding:9px 10px;cursor:pointer;color:#172842;font:inherit; }
        .lv-entry:hover,.lv-action:hover { background:#f2f6ff;border-color:#9db9fb; }
        .lv-title { font-weight:700;font-size:12px;overflow-wrap:anywhere; }
        .lv-user { color:#65748b;font-size:11px;overflow-wrap:anywhere;margin-top:2px; }
        .lv-action { background:#175df5;color:#fff;text-align:center;font-weight:700;border-color:#175df5;margin-top:8px; }
        .lv-action:hover { background:#0e4cd1;color:#fff; }
        .lv-action.secondary { background:#fff;color:#175df5;border-color:#b7c8e8; }
        .lv-action.secondary:hover { background:#f2f6ff; }
        .lv-note { color:#5f6f86;font-size:12px;padding:7px 1px;overflow-wrap:anywhere; }
        .lv-lock { color:#8f321e;background:#fff5f2;border:1px solid #f4d5ce;border-radius:9px;padding:9px;font-size:12px; }
        .lv-unlock-form { display:grid;gap:8px;margin-top:9px; }
        .lv-unlock-label { display:block;color:#34445d;font-size:11px;font-weight:750; }
        .lv-master-password { display:block;width:100%;min-width:0;box-sizing:border-box;padding:10px 11px;border:1px solid #cfd8e6;border-radius:9px;background:#fff;color:#172842;font:13px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;outline-offset:2px; }
        .lv-master-password:focus { border-color:#2563eb;outline:2px solid rgba(37,99,235,.17); }
        .lv-unlock-error { color:#b42318;font-size:11px;overflow-wrap:anywhere; }
        .lv-foot { margin-top:9px;color:#718096;font-size:10px; }
        @media (prefers-color-scheme: dark) { .lv-panel {background:#17202d;color:#e7edf7;border-color:#38485d;} .lv-brand,.lv-entry {color:#e7edf7;} .lv-entry {background:#202c3b;border-color:#3a4b61;} .lv-entry:hover {background:#293b52;} .lv-user,.lv-sub,.lv-foot,.lv-note {color:#aab9cc;} .lv-lock {background:#382b2b;color:#ffd4ca;border-color:#674240;} .lv-unlock-label {color:#dbe5f2;} .lv-master-password {background:#202c3b;color:#e7edf7;border-color:#3a4b61;} .lv-unlock-error {color:#ff9f95;} .lv-action.secondary {background:#202c3b;color:#a9c2ff;border-color:#3a4b61;} }
      `;
      panel = document.createElement('div');
      panel.className = 'lv-panel';
      shadow.append(styles, panel);
    }
    configureHostPosition(nextRoot, nextMode);
    nextRoot.append(host);
    uiMountRoot = nextRoot;
    uiMountMode = nextMode;
  }

  function clearPanel() {
    activeTopPickerRequestId = null;
    if (panel) {
      panel.replaceChildren();
      panel.style.display = 'none';
    }
    activeField = null;
    if (host?.isConnected) host.remove();
    restoreModifiedRootPosition();
    uiMountRoot = null;
    uiMountMode = 'viewport';
  }

  function placePanel(field, _unusedPromote = true) {
    if (field && (!field.isConnected || !isVisible(field))) return;
    ensureUi(field || activeField, !field);
    panel.style.display = 'block';

    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const container = uiMountMode === 'container' ? uiMountRoot : null;
    const containerRect = container?.getBoundingClientRect();
    const containerWidth = container ? Math.max(200, container.clientWidth || containerRect.width) : viewportWidth;
    const containerHeight = container ? Math.max(160, container.clientHeight || containerRect.height) : viewportHeight;
    const width = Math.min(340, Math.max(200, containerWidth - 16), viewportWidth - 24);
    panel.style.width = `${width}px`;
    panel.style.maxHeight = `${Math.max(150, Math.min(460, containerHeight - 20, viewportHeight - 24))}px`;

    let left = (containerWidth - width) / 2;
    let top = (containerHeight - 120) / 2;
    if (field) {
      const rect = field.getBoundingClientRect();
      if (container) {
        left = rect.left - containerRect.left + container.scrollLeft - container.clientLeft;
        top = rect.bottom - containerRect.top + container.scrollTop - container.clientTop + 8;
      } else {
        left = rect.left;
        top = rect.bottom + 8;
      }
    }

    // Set provisional coordinates before measuring the rendered menu.
    panel.style.left = `${Math.max(8, Math.min(left, containerWidth - width - 8))}px`;
    panel.style.top = `${Math.max(8, top)}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';

    const height = panel.getBoundingClientRect().height;
    if (field) {
      const rect = field.getBoundingClientRect();
      const fieldTop = container ? rect.top - containerRect.top + container.scrollTop - container.clientTop : rect.top;
      const fieldBottom = container ? rect.bottom - containerRect.top + container.scrollTop - container.clientTop : rect.bottom;
      const below = fieldBottom + 8;
      const above = fieldTop - height - 8;
      top = below + height <= containerHeight - 8 ? below : Math.max(8, above);
    } else {
      top = Math.max(8, (containerHeight - height) / 2);
    }
    panel.style.top = `${Math.max(8, Math.min(top, containerHeight - height - 8))}px`;
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function makeHeader(subtitle) {
    const head = makeElement('div', 'lv-head');
    head.append(makeElement('div', 'lv-logo', '🔐'));
    const copy = makeElement('div');
    copy.append(makeElement('div', 'lv-brand', 'Local Vault'), makeElement('div', 'lv-sub', subtitle || SITE));
    head.append(copy);
    const close = makeElement('button', 'lv-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close Local Vault picker');
    close.addEventListener('click', clearPanel);
    head.append(close);
    return head;
  }

  function visiblePasswordFields(root = document) {
    return [...root.querySelectorAll('input[type="password"]')]
      .filter((field) => isVisible(field) && !field.disabled && !field.readOnly);
  }

  function findUsernameField(passwordField) {
    const form = passwordField?.closest('form') || document;
    const fields = [...form.querySelectorAll('input:not([type="password"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="search"])')]
      .filter((field) => isVisible(field) && !field.disabled && !field.readOnly);
    const hinted = fields.find((field) => {
      const hints = fieldHints(field);
      return field.autocomplete === 'username' || field.autocomplete === 'email' || field.autocomplete === 'tel' ||
        /user.?name|user.?id|login|e.?mail|identifier|account|mobile|phone|telephone|msisdn|customer.?id|member.?id/.test(hints) || field.type === 'email' || field.type === 'tel';
    });
    return hinted || fields.find((field) => ['text', 'tel', 'number', 'email'].includes(field.type));
  }

  function readCandidate(sourceField) {
    const passwordField = visiblePasswordFields().find((field) => field.value) ||
      visiblePasswordFields().find((field) => field === sourceField) || visiblePasswordFields()[0];
    if (!passwordField?.value) return null;
    const usernameField = findUsernameField(passwordField);
    const username = usernameField?.value || lastObservedUsername || '';
    return {
      site: SITE,
      title: (document.title || location.hostname).slice(0, 160),
      username: String(username).slice(0, 1024),
      password: String(passwordField.value).slice(0, 4096)
    };
  }

  async function saveCandidate(candidate, openManager = true) {
    if (!candidate?.password) return { ok: false };
    try {
      return await chrome.runtime.sendMessage({
        type: 'localVault:queueCapture',
        ...candidate,
        site: SITE,
        openManager
      });
    } catch {
      return { ok: false };
    }
  }

  function addSaveButton(field, candidate) {
    if (!candidate?.password) return;
    const button = makeElement('button', 'lv-action secondary', 'Save / update this login');
    button.type = 'button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      button.textContent = 'Opening Local Vault…';
      const result = await saveCandidate(candidate, true);
      if (!result?.ok) {
        button.disabled = false;
        button.textContent = 'Save / update this login';
        return;
      }
      panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', 'Review the login and confirm Save or Update in Local Vault.'));
      placePanel(field || null);
    });
    panel.append(button);
  }

  function renderInlineUnlock({ site = SITE, field = null, candidate = null, requestId = null, onUnlocked } = {}) {
    panel.replaceChildren(makeHeader(site));
    panel.append(makeElement('div', 'lv-note', 'Your vault is locked. Enter your master password here to view saved logins for this site.'));

    const form = makeElement('form', 'lv-unlock-form');
    const label = makeElement('label', 'lv-unlock-label', 'Master password');
    const passwordInput = makeElement('input', 'lv-master-password');
    passwordInput.type = 'password';
    passwordInput.autocomplete = 'off';
    passwordInput.name = 'local-vault-master-password';
    passwordInput.maxLength = 1024;
    passwordInput.required = true;
    passwordInput.spellcheck = false;
    passwordInput.setAttribute('aria-label', 'Local Vault master password');
    label.htmlFor = 'lv-master-password';
    passwordInput.id = 'lv-master-password';

    const submit = makeElement('button', 'lv-action', 'Unlock & show logins');
    submit.type = 'submit';
    const error = makeElement('div', 'lv-unlock-error');
    error.setAttribute('role', 'status');
    error.setAttribute('aria-live', 'polite');
    form.append(label, passwordInput, submit, error);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      let masterPassword = passwordInput.value;
      if (!masterPassword) return;
      passwordInput.value = '';
      submit.disabled = true;
      submit.textContent = 'Unlocking…';
      error.textContent = '';
      let response;
      try {
        const request = { type: 'localVault:unlockFromPage', masterPassword, site };
        if (requestId) request.requestId = requestId;
        response = await chrome.runtime.sendMessage(request);
      } catch {
        response = null;
      } finally {
        // Do not keep the password in the DOM or local closure after the request.
        masterPassword = '';
        passwordInput.value = '';
      }
      if (!response?.ok) {
        error.textContent = response?.reason === 'unlock-failed'
          ? 'Master password is incorrect, or the vault data could not be verified.'
          : response?.reason === 'route-expired'
            ? 'This login request expired. Focus the login field and try again.'
            : 'Could not unlock the vault. Check the extension and try again.';
        submit.disabled = false;
        submit.textContent = 'Unlock & show logins';
        passwordInput.focus();
        return;
      }
      submit.textContent = 'Vault unlocked';
      error.textContent = 'Loading saved logins…';
      try {
        await onUnlocked?.();
      } catch {
        error.textContent = 'Vault unlocked, but credentials could not be loaded. Try focusing the login field again.';
        submit.disabled = false;
        submit.textContent = 'Retry';
      }
    });

    panel.append(form);
    if (candidate && field) addSaveButton(field, candidate);
    panel.append(makeElement('div', 'lv-foot', 'Your master password is sent only to Local Vault’s extension background and is not returned to this website.'));
    placePanel(field);
    passwordInput.focus({ preventScroll: true });
  }

  function askToUnlock(field, candidate) {
    renderInlineUnlock({
      site: SITE,
      field,
      candidate,
      onUnlocked: async () => {
        if (field?.isConnected) await inspectField(field);
      }
    });
  }

  function showNoMatches(field, candidate) {
    panel.replaceChildren(makeHeader(SITE));
    panel.append(makeElement('div', 'lv-note', `No saved website logins for ${SITE}.`));
    if (candidate) addSaveButton(field, candidate);
    const add = makeElement('button', `lv-action${candidate ? ' secondary' : ''}`, 'Open password manager');
    add.type = 'button';
    add.addEventListener('click', () => {
      clearPanel();
      chrome.runtime.sendMessage({ type: 'localVault:openManager' });
    });
    panel.append(add);
    placePanel(field);
  }

  function setFieldValue(field, value) {
    if (!field || !field.isConnected) return;
    if (document.activeElement !== field) field.focus({ preventScroll: true });
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    if (setter) setter.call(field, value); else field.value = value;
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fillCredential(credential, sourceField) {
    if (credential.site !== SITE || credential.authType === 'basic') return;
    isFilling = true;
    const passwordFields = visiblePasswordFields();
    const passwordField = passwordFields.find((field) => !field.value) || passwordFields.find((field) => field === sourceField) || passwordFields[0];
    if (passwordField) {
      const usernameField = findUsernameField(passwordField);
      if (credential.username && usernameField) setFieldValue(usernameField, credential.username);
      setFieldValue(passwordField, credential.password);
    } else if (credential.username && sourceField instanceof HTMLInputElement) {
      setFieldValue(sourceField, credential.username);
    } else {
      isFilling = false;
      panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', 'No suitable username, email, mobile, or password field is visible. Focus the next step and select the login again.'));
      placePanel(sourceField);
      return false;
    }
    isFilling = false;
    panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', passwordField ? 'Login details filled. Review them before continuing.' : 'Username / email filled. Continue to the password step, then select this login again.'));
    placePanel(sourceField);
    window.setTimeout(clearPanel, 2200);
    return true;
  }

  async function inspectField(field) {
    if (!isPotentialLoginField(field)) return;
    activeField = field;
    ensureUi(field);
    const thisRequest = ++requestSequence;
    const candidate = readCandidate(field);
    panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', 'Checking Local Vault…'));
    placePanel(field);
    let response;
    try {
      response = await chrome.runtime.sendMessage({ type: 'localVault:getMatches', site: SITE });
    } catch {
      response = null;
    }
    if (thisRequest !== requestSequence || activeField !== field || !field.isConnected) return;
    if (!response?.ok && response?.locked) {
      askToUnlock(field, candidate);
      return;
    }
    if (!response?.ok) {
      let detail = 'Local Vault could not reach its background service. Try unlocking the vault again; if the extension was just reloaded, refresh this page.';
      if (response?.reason === 'site-mismatch') {
        detail = 'This frame’s hostname does not match the requested site. Use the toolbar picker for this frame or open the login directly.';
      } else if (response?.reason === 'unsupported-page') {
        detail = 'This frame is not a regular HTTP or HTTPS page, so inline autofill is unavailable here.';
      } else if (response?.reason === 'internal-error') {
        detail = 'Local Vault’s background service returned an error. Lock and unlock the vault, then try again.';
      }
      panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', detail));
      const retry = makeElement('button', 'lv-action secondary', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', () => inspectField(field).catch(() => clearPanel()));
      panel.append(retry);
      if (candidate) addSaveButton(field, candidate);
      placePanel(field);
      return;
    }
    const credentials = Array.isArray(response.credentials) ? response.credentials : [];
    if (!credentials.length) {
      showNoMatches(field, candidate);
      return;
    }
    panel.replaceChildren(makeHeader(`Choose a login for ${SITE}`));
    const list = makeElement('div', 'lv-list');
    for (const credential of credentials.slice(0, 30)) {
      const button = makeElement('button', 'lv-entry');
      button.type = 'button';
      button.append(makeElement('div', 'lv-title', credential.title || credential.username || 'Saved login'));
      button.append(makeElement('div', 'lv-user', credential.username || 'No username saved'));
      button.addEventListener('click', () => {
        if (location.protocol === 'http:') {
          panel.replaceChildren(
            makeHeader(SITE),
            makeElement('div', 'lv-lock', 'This page uses unencrypted HTTP. The network or page can potentially read the password. Only continue if this is a trusted local/internal service.'),
          );
          const continueButton = makeElement('button', 'lv-action', 'Fill over HTTP anyway');
          continueButton.type = 'button';
          continueButton.addEventListener('click', () => requestAndFillCredential(credential.id, field, continueButton));
          const cancelButton = makeElement('button', 'lv-action secondary', 'Cancel');
          cancelButton.type = 'button';
          cancelButton.addEventListener('click', () => inspectField(field).catch(() => clearPanel()));
          panel.append(continueButton, cancelButton);
          placePanel(field);
          return;
        }
        requestAndFillCredential(credential.id, field, button);
      });
      list.append(button);
    }
    panel.append(list);
    if (candidate) addSaveButton(field, candidate);
    panel.append(makeElement('div', 'lv-foot', 'Matching entries are limited to this exact domain and port.'));
    placePanel(field);
  }

  async function requestAndFillCredential(credentialId, field, button) {
    if (button) {
      button.disabled = true;
      const title = button.querySelector?.('.lv-title');
      if (title) title.textContent = 'Retrieving selected login…';
      else button.textContent = 'Retrieving selected login…';
    }
    let selected;
    try {
      selected = await chrome.runtime.sendMessage({ type: 'localVault:getCredential', site: SITE, credentialId });
    } catch { selected = null; }
    if (!selected?.ok || !selected.credential) {
      panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', 'Could not retrieve this login. Unlock Local Vault again and retry.'));
      placePanel(field);
      return;
    }
    fillCredential(selected.credential, field);
  }

  function addRoutedSaveButton(site, requestId) {
    const save = makeElement('button', 'lv-action secondary', 'Save / update this login');
    save.type = 'button';
    save.addEventListener('click', async () => {
      save.disabled = true;
      save.textContent = 'Checking login fields…';
      let response;
      try {
        response = await chrome.runtime.sendMessage({ type: 'localVault:saveCurrentFrameLogin', requestId });
      } catch { response = null; }
      // A newly captured login triggers a topFrameSavePrompt that replaces this UI.
      if (activeTopPickerRequestId !== requestId) return;
      if (response?.ok && response.alreadySaved) {
        panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', 'This username and password are already saved in Local Vault.'));
        placePanel(null);
      } else if (!response?.ok) {
        save.disabled = false;
        save.textContent = 'Save / update this login';
        const note = makeElement('div', 'lv-note', 'No password was found in the embedded login form. Enter a password and try again.');
        panel.append(note);
        placePanel(null);
      }
    });
    panel.append(save);
  }

  async function showTopFramePicker(message) {
    if (!IS_TOP_FRAME || !message?.requestId || !message.site) return;
    const requestId = String(message.requestId);
    const site = String(message.site).toLowerCase();
    activeTopPickerRequestId = requestId;
    activeField = null;
    ensureUi(null, true);
    panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', 'Checking Local Vault…'));
    placePanel(null);

    let response;
    try {
      response = await chrome.runtime.sendMessage({ type: 'localVault:getRoutedMatches', requestId });
    } catch { response = null; }
    if (activeTopPickerRequestId !== requestId) return;

    if (!response?.ok && response?.locked) {
      renderInlineUnlock({
        site,
        requestId,
        onUnlocked: async () => {
          if (activeTopPickerRequestId === requestId) await showTopFramePicker(message);
        }
      });
      if (message.hasCandidate === true) addRoutedSaveButton(site, requestId);
      return;
    }
    if (!response?.ok) {
      panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', 'This login frame is no longer available. Focus its login field and try again.'));
      placePanel(null);
      return;
    }

    const credentials = Array.isArray(response.credentials) ? response.credentials : [];
    if (!credentials.length) {
      panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', `No saved website logins for ${site}.`));
      const add = makeElement('button', 'lv-action', 'Open password manager');
      add.type = 'button';
      add.addEventListener('click', () => {
        clearPanel();
        chrome.runtime.sendMessage({ type: 'localVault:openManager' });
      });
      panel.append(add);
      if (message.hasCandidate === true) addRoutedSaveButton(site, requestId);
      panel.append(makeElement('div', 'lv-foot', 'This picker is displayed in the main page so it stays above embedded login dialogs.'));
      placePanel(null);
      return;
    }

    panel.replaceChildren(makeHeader(`Choose a login for ${site}`));
    const list = makeElement('div', 'lv-list');
    for (const credential of credentials.slice(0, 30)) {
      const button = makeElement('button', 'lv-entry');
      button.type = 'button';
      button.append(makeElement('div', 'lv-title', credential.title || credential.username || 'Saved login'));
      button.append(makeElement('div', 'lv-user', credential.username || 'No username saved'));
      button.addEventListener('click', async () => {
        if (activeTopPickerRequestId !== requestId) return;
        if (message.secure !== true) {
          panel.replaceChildren(
            makeHeader(site),
            makeElement('div', 'lv-lock', 'This page uses unencrypted HTTP. The network or page can potentially read the password. Only continue if this is a trusted local/internal service.')
          );
          const proceed = makeElement('button', 'lv-action', 'Fill over HTTP anyway');
          proceed.type = 'button';
          proceed.addEventListener('click', () => fillRoutedFromTop(requestId, credential.id, site));
          const cancel = makeElement('button', 'lv-action secondary', 'Cancel');
          cancel.type = 'button';
          cancel.addEventListener('click', clearPanel);
          panel.append(proceed, cancel);
          placePanel(null);
          return;
        }
        await fillRoutedFromTop(requestId, credential.id, site);
      });
      list.append(button);
    }
    panel.append(list);
    if (message.hasCandidate === true) addRoutedSaveButton(site, requestId);
    panel.append(makeElement('div', 'lv-foot', 'The password is sent only to the frame that requested this login.'));
    placePanel(null);
  }

  async function fillRoutedFromTop(requestId, credentialId, site) {
    if (!IS_TOP_FRAME || activeTopPickerRequestId !== requestId) return;
    const buttons = panel.querySelectorAll('button');
    buttons.forEach((button) => { button.disabled = true; });
    panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', 'Filling the selected login…'));
    placePanel(null);
    let result;
    try {
      result = await chrome.runtime.sendMessage({
        type: 'localVault:fillRoutedCredential', requestId, credentialId
      });
    } catch { result = null; }
    if (activeTopPickerRequestId !== requestId) return;
    if (result?.ok) {
      panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', 'Login details filled. Review them before continuing.'));
      placePanel(null);
      window.setTimeout(() => {
        if (activeTopPickerRequestId === requestId) clearPanel();
      }, 2200);
    } else {
      panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', 'Could not fill this login. The frame may have changed; focus the login field and try again.'));
      placePanel(null);
    }
  }

  function requestTopFramePicker(field) {
    if (!field || !field.isConnected) return;
    if (IS_TOP_FRAME) {
      inspectField(field).catch(() => clearPanel());
      return;
    }
    const requestId = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`);
    activeField = field;
    activeFrameRouteId = requestId;
    const fieldType = field.type || field.getAttribute('inputmode') || 'login';
    chrome.runtime.sendMessage({
      type: 'localVault:requestTopFramePicker', requestId, site: SITE, fieldType,
      secure: location.protocol === 'https:', hasCandidate: Boolean(readCandidate(field)?.password)
    }).then((response) => {
      if (!response?.ok && activeFrameRouteId === requestId && field.isConnected) {
        // Fallback for pages where the main-frame content script is unavailable.
        inspectField(field).catch(() => clearPanel());
      }
    }).catch(() => {
      if (activeFrameRouteId === requestId && field.isConnected) inspectField(field).catch(() => clearPanel());
    });
  }

  function showTopFrameSavePrompt(message) {
    if (!IS_TOP_FRAME || !message?.requestId || !message.capture?.id || !message.capture?.site) return;
    const requestId = String(message.requestId);
    const capture = message.capture;
    activeTopPickerRequestId = requestId;
    activeField = null;
    ensureUi(null, true);
    panel.replaceChildren(makeHeader('Save this login?'));
    panel.append(makeElement('div', 'lv-note', `Save the login you just submitted${capture.username ? ` for ${capture.username}` : ''} on ${capture.site}?`));
    const save = makeElement('button', 'lv-action', 'Review and save login');
    save.type = 'button';
    save.addEventListener('click', async () => {
      save.disabled = true;
      save.textContent = 'Opening Local Vault…';
      let response;
      try {
        response = await chrome.runtime.sendMessage({
          type: 'localVault:openRoutedPendingCapture', requestId, captureId: capture.id
        });
      } catch { response = null; }
      if (!response?.ok && activeTopPickerRequestId === requestId) {
        panel.replaceChildren(makeHeader(capture.site), makeElement('div', 'lv-note', 'This save suggestion expired. Submit the form again to review it.'));
        placePanel(null);
      }
    });
    const dismiss = makeElement('button', 'lv-action secondary', 'Not now');
    dismiss.type = 'button';
    dismiss.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'localVault:clearRoutedPendingCapture', requestId, captureId: capture.id });
      if (activeTopPickerRequestId === requestId) clearPanel();
    });
    panel.append(save, dismiss, makeElement('div', 'lv-foot', 'The password stays in the extension background until you confirm saving in Local Vault.'));
    placePanel(null);
  }

  function showPendingCapturePrompt(capture, field = null) {
    if (!capture || capture.site !== SITE || Number(capture.expiresAt) <= Date.now()) return;
    activeField = field;
    ensureUi(field, !field);
    panel.replaceChildren(makeHeader('Save this login?'));
    panel.append(makeElement('div', 'lv-note', `Save the login you just submitted${capture.username ? ` for ${capture.username}` : ''}?`));
    const save = makeElement('button', 'lv-action', 'Review and save login');
    save.type = 'button';
    save.addEventListener('click', async () => {
      save.disabled = true;
      save.textContent = 'Opening Local Vault…';
      const response = await chrome.runtime.sendMessage({ type: 'localVault:openPendingCapture', captureId: capture.id });
      if (!response?.ok) {
        panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', 'This save suggestion has expired. Focus the login fields and try again.'));
      }
    });
    const dismiss = makeElement('button', 'lv-action secondary', 'Not now');
    dismiss.type = 'button';
    dismiss.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'localVault:clearPendingCapture', captureId: capture.id });
      clearPanel();
    });
    panel.append(save, dismiss, makeElement('div', 'lv-foot', 'The credentials are only suggested temporarily. They are not added until you confirm in Local Vault.'));
    placePanel(field);
  }

  async function showPendingForThisPage() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'localVault:getPendingForPage' });
      const capture = response?.captures?.[0];
      if (capture) showPendingCapturePrompt(capture);
    } catch { /* Pending suggestions are optional. */ }
  }

  function rememberUsername(field) {
    if (!(field instanceof HTMLInputElement) || field.type === 'password') return;
    if (!isPotentialLoginField(field)) return;
    const hints = fieldHints(field);
    if (/user.?name|user.?id|login|e.?mail|identifier|account|mobile|phone|telephone|msisdn|customer.?id|member.?id/.test(hints) || field.type === 'email' || field.type === 'tel') {
      if (field.value) lastObservedUsername = field.value;
    }
  }

  document.addEventListener('focusin', (event) => {
    if (isFilling) return;
    const target = event.target;
    rememberUsername(target);
    if (target instanceof HTMLInputElement && isPotentialLoginField(target)) {
      requestTopFramePicker(target);
    }
  }, true);

  document.addEventListener('input', (event) => {
    if (isFilling) return;
    const target = event.target;
    rememberUsername(target);
    if (!(target instanceof HTMLInputElement) || !isPotentialLoginField(target)) return;
    clearTimeout(inputTimer);
    inputTimer = window.setTimeout(() => requestTopFramePicker(target), 180);
  }, true);

  document.addEventListener('submit', (event) => {
    if (isFilling) return;
    const form = event.target instanceof HTMLFormElement ? event.target : null;
    if (!form) return;
    const passwordField = visiblePasswordFields(form).find((field) => field.value);
    if (!passwordField) return;
    const usernameField = findUsernameField(passwordField);
    const candidate = {
      site: SITE,
      title: (document.title || location.hostname).slice(0, 160),
      username: String(usernameField?.value || lastObservedUsername || '').slice(0, 1024),
      password: String(passwordField.value).slice(0, 4096)
    };
    if (!candidate.password) return;
    // Avoid prompting on every normal sign-in when this exact username/password is already saved.
    // If the vault is locked, the background cannot compare entries, so keep the short-lived suggestion.
    chrome.runtime.sendMessage({ type: 'localVault:queueCapture', ...candidate, openManager: false })
      .then((response) => {
        if (response?.ok && !response.alreadySaved && IS_TOP_FRAME) {
          showPendingCapturePrompt({ ...candidate, id: response.captureId, expiresAt: Date.now() + 5 * 60 * 1000 }, passwordField);
        }
      }).catch(() => {});
  }, true);

  document.addEventListener('pointerdown', (event) => {
    if (host?.isConnected && !host.contains(event.target)) clearPanel();
  }, true);

  window.addEventListener('resize', () => { if (activeField) placePanel(activeField, false); }, { passive: true });
  window.addEventListener('scroll', () => { if (activeField) placePanel(activeField, false); }, { passive: true, capture: true });
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'localVault:topFramePicker' && IS_TOP_FRAME) {
      showTopFramePicker(message).catch(() => clearPanel());
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'localVault:topFrameSavePrompt' && IS_TOP_FRAME) {
      showTopFrameSavePrompt(message);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'localVault:saveCurrentLoginFromFrame' && !IS_TOP_FRAME) {
      if (message.requestId !== activeFrameRouteId || !activeField?.isConnected) {
        sendResponse({ ok: false, reason: 'frame-or-route-mismatch' });
        return false;
      }
      const candidate = readCandidate(activeField);
      if (!candidate?.password) {
        sendResponse({ ok: false, reason: 'password-required' });
        return false;
      }
      saveCandidate(candidate, false).then((result) => {
        sendResponse({ ok: Boolean(result?.ok), alreadySaved: result?.alreadySaved === true });
      }).catch(() => sendResponse({ ok: false, reason: 'save-failed' }));
      return true;
    }
    if (message?.type === 'localVault:fillIntoFrame' && !IS_TOP_FRAME) {
      const credential = message.credential;
      if (message.requestId !== activeFrameRouteId || !activeField?.isConnected ||
          !credential || credential.site !== SITE || credential.authType === 'basic') {
        sendResponse({ ok: false, reason: 'frame-or-site-mismatch' });
        return false;
      }
      const filled = fillCredential(credential, activeField);
      sendResponse({ ok: Boolean(filled), reason: filled ? undefined : 'no-suitable-fields' });
      return false;
    }
    if (message?.type === 'localVault:sessionChanged' && activeField?.isConnected) requestTopFramePicker(activeField);
    return false;
  });

  const initial = document.activeElement;
  if (initial instanceof HTMLInputElement && isPotentialLoginField(initial)) requestTopFramePicker(initial);
  showPendingForThisPage();
})();
