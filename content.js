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
  let routedPickerAnchor = null;
  let uiMountRoot = null;
  let uiMountMode = 'viewport';
  let modifiedPositionRoot = null;
  let originalRootPosition = null;

  function isVisible(element) {
    if (!element || !element.getClientRects().length) return false;
    const style = getComputedStyle(element);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
  }

  const identifierTypes = ['text', 'email', 'tel', 'number'];
  const loginHints = /\b(?:log ?in|sign ?in|sign ?up|register|authenticate|auth)\b/i;
  const usernameHints = /\b(?:user ?name|user ?id|log ?in|sign ?in)\b/i;
  const identifierHints = /\b(?:e ?mail|identifier|account|mobile|phone|cell ?phone|telephone|msisdn|customer ?id|member ?id)\b/i;

  function hintText(...parts) {
    return parts.join(' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  }

  function fieldHints(field) {
    return hintText(field.name, field.id, field.placeholder, field.getAttribute('aria-label'),
      field.getAttribute('data-testid'), ...Array.from(field.labels || [], (label) => label.textContent));
  }

  function isSearchField(field, hints) {
    return field.type === 'search' || field.matches('[role="searchbox" i]') ||
      Boolean(field.closest('search, [role="search" i]') || field.form?.matches('[role="search" i]')) ||
      /\b(?:search(?:box|bar|field|input|term)?|filter|look ?up|query)\b/i.test(hints);
  }

  function hasLoginContext(field) {
    const form = field.form;
    const scope = form || field.closest('dialog, [role="dialog"]');
    if (!scope) return false;
    const controls = form ? Array.from(form.elements) : [...scope.querySelectorAll('input, button')];
    if (controls.some((control) => control.type === 'password' && isVisible(control) && !control.disabled && !control.readOnly)) return true;
    if (loginHints.test(hintText(scope.id, scope.getAttribute('name'), scope.getAttribute('aria-label'),
      form?.getAttribute('action')?.split(/[?#]/)[0]))) return true;
    return controls.some((control) => control.type === 'submit' &&
      loginHints.test(hintText(control.value, control.textContent, control.getAttribute('aria-label'))));
  }

  function hasUsernameHint(field, hints) {
    return /(?:^|\s)username$/i.test(field.autocomplete.trim()) || usernameHints.test(hints);
  }

  function hasIdentifierHint(field, hints) {
    return ['email', 'tel'].includes(field.type) || /^(?:email|tel)$/i.test(field.getAttribute('inputmode') || '') ||
      /(?:^|\s)(?:email|tel(?:-\w+)?)$/i.test(field.autocomplete.trim()) || identifierHints.test(hints);
  }

  function isPotentialLoginField(field) {
    if (!(field instanceof HTMLInputElement) || !isVisible(field) || field.disabled || field.readOnly) return false;
    if (field.type === 'password') return true;
    if (!identifierTypes.includes(field.type)) return false;
    const hints = fieldHints(field);
    if (isSearchField(field, hints)) return false;
    return hasUsernameHint(field, hints) || (hasIdentifierHint(field, hints) && hasLoginContext(field));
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
        .lv-capture-form { display:grid; gap:8px; margin-top:8px; }
        .lv-capture-label { display:grid; gap:4px; color:#34445d; font-size:11px; font-weight:750; }
        .lv-capture-input { display:block; width:100%; min-width:0; box-sizing:border-box; padding:9px 10px; border:1px solid #cfd8e6; border-radius:8px; background:#fff; color:#172842; font:13px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; outline-offset:2px; }
        .lv-capture-input:focus { border-color:#2563eb; outline:2px solid rgba(37,99,235,.17); }
        .lv-capture-password-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:6px; }
        .lv-capture-toggle { border:1px solid #cfd8e6; border-radius:8px; padding:0 9px; background:#f8fafc; color:#34445d; font:inherit; cursor:pointer; }
        .lv-capture-actions { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
        .lv-capture-actions .lv-action { margin-top:4px; }
        .lv-foot { margin-top:9px;color:#718096;font-size:10px; }
        @media (prefers-color-scheme: dark) { .lv-panel {background:#17202d;color:#e7edf7;border-color:#38485d;} .lv-brand,.lv-entry {color:#e7edf7;} .lv-entry {background:#202c3b;border-color:#3a4b61;} .lv-entry:hover {background:#293b52;} .lv-user,.lv-sub,.lv-foot,.lv-note {color:#aab9cc;} .lv-lock {background:#382b2b;color:#ffd4ca;border-color:#674240;} .lv-unlock-label {color:#dbe5f2;} .lv-master-password {background:#202c3b;color:#e7edf7;border-color:#3a4b61;} .lv-capture-label {color:#dbe5f2;} .lv-capture-input {background:#202c3b;color:#e7edf7;border-color:#3a4b61;} .lv-capture-toggle {background:#202c3b;color:#dbe5f2;border-color:#3a4b61;} .lv-unlock-error {color:#ff9f95;} .lv-action.secondary {background:#202c3b;color:#a9c2ff;border-color:#3a4b61;} }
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
    routedPickerAnchor = null;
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

  function placePanel(field) {
    const anchor = field || routedPickerAnchor;
    if (anchor && (!anchor.isConnected || !isVisible(anchor))) {
      if (panel) panel.style.display = 'none';
      return false;
    }
    ensureUi(anchor || activeField, !anchor);
    panel.style.display = 'block';

    const gap = 8;
    const container = uiMountMode === 'container' ? uiMountRoot : null;
    const bounds = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    if (container) {
      const rect = container.getBoundingClientRect();
      const style = getComputedStyle(container);
      if (!anchor || style.overflowX !== 'visible') {
        bounds.left = Math.max(bounds.left, rect.left + container.clientLeft);
        bounds.right = Math.min(bounds.right, rect.left + container.clientLeft + container.clientWidth);
      }
      if (!anchor || style.overflowY !== 'visible') {
        bounds.top = Math.max(bounds.top, rect.top + container.clientTop);
        bounds.bottom = Math.min(bounds.bottom, rect.top + container.clientTop + container.clientHeight);
      }
    }
    const width = Math.min(340, bounds.right - bounds.left - 2 * gap);
    const maxHeight = Math.min(460, bounds.bottom - bounds.top - 2 * gap);
    const rect = anchor?.getBoundingClientRect();
    if (width <= 0 || maxHeight <= 0 || (rect &&
        (rect.right <= bounds.left || rect.left >= bounds.right || rect.bottom <= bounds.top || rect.top >= bounds.bottom))) {
      panel.style.display = 'none';
      return false;
    }
    panel.style.width = `${width}px`;
    panel.style.maxHeight = `${maxHeight}px`;
    const height = panel.getBoundingClientRect().height;
    let left = (bounds.left + bounds.right - width) / 2;
    let top = (bounds.top + bounds.bottom - height) / 2;
    let bottom = null;
    if (rect) {
      const alignedLeft = Math.max(bounds.left + gap, Math.min(rect.left, bounds.right - gap - width));
      const alignedTop = Math.max(bounds.top + gap, Math.min(rect.top, bounds.bottom - gap - height));
      const below = bounds.bottom - rect.bottom - 2 * gap;
      const above = rect.top - bounds.top - 2 * gap;
      if (below >= height) {
        [left, top] = [alignedLeft, rect.bottom + gap];
      } else if (bounds.right - rect.right - 2 * gap >= width) {
        [left, top] = [rect.right + gap, alignedTop];
      } else if (rect.left - bounds.left - 2 * gap >= width) {
        [left, top] = [rect.left - gap - width, alignedTop];
      } else {
        const space = Math.max(below, above);
        if (space < Math.min(64, height)) {
          panel.style.display = 'none';
          return false;
        }
        left = alignedLeft;
        if (above > below) bottom = rect.top - gap;
        else top = rect.bottom + gap;
      }
      const heightLimit = bottom === null ? bounds.bottom - gap - top : bottom - bounds.top - gap;
      panel.style.maxHeight = `${Math.min(maxHeight, heightLimit)}px`;
    }

    // The host's viewport origin accounts for the modal's borders and scroll offset.
    const origin = host.getBoundingClientRect();
    panel.style.left = `${left - origin.left}px`;
    panel.style.top = bottom === null ? `${top - origin.top}px` : 'auto';
    panel.style.bottom = bottom === null ? 'auto' : `${origin.top - bottom}px`;
    return true;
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
    const form = passwordField?.form;
    const controls = form ? Array.from(form.elements) : [...document.querySelectorAll('input')];
    const fields = controls.filter((field) => field instanceof HTMLInputElement &&
      identifierTypes.includes(field.type) && isVisible(field) && !field.disabled && !field.readOnly)
      .map((field) => ({ field, hints: fieldHints(field) }))
      .filter(({ field, hints }) => !isSearchField(field, hints));
    const hinted = fields.find(({ field, hints }) => hasUsernameHint(field, hints) || hasIdentifierHint(field, hints));
    return (hinted || fields[0])?.field;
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

  async function saveCandidate(candidate) {
    if (!candidate?.password) return { ok: false };
    try {
      return await chrome.runtime.sendMessage({
        type: 'localVault:queueCapture',
        ...candidate,
        site: SITE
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
      button.textContent = 'Preparing save…';
      const result = await saveCandidate(candidate);
      if (!result?.ok) {
        button.disabled = false;
        button.textContent = 'Save / update this login';
        const note = makeElement('div', 'lv-note', 'Could not capture this login. Ensure a password is present and try again.');
        panel.append(note);
        return;
      }
      if (result.alreadySaved) {
        panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', 'This exact username and password are already saved.'));
        placePanel(field || null);
        return;
      }
      if (result.routedToTop) {
        panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', 'The save prompt is displayed in the main page.'));
        placePanel(field || null);
        return;
      }
      showPendingCapturePrompt({
        id: result.captureId, site: SITE, title: candidate.title, username: candidate.username, password: candidate.password,
        suggestedAction: result.suggestedAction, expiresAt: Date.now() + 5 * 60 * 1000
      }, field);
    });
    panel.append(button);
  }

  function renderInlineUnlock({
    site = SITE, field = null, candidate = null, requestId = null,
    commitCaptureId = null, forceNew = false, onUnlocked, returnToCapture = null
  } = {}) {
    panel.replaceChildren(makeHeader(site));
    panel.append(makeElement('div', 'lv-note', commitCaptureId
      ? `Enter your master password to ${forceNew ? 'save this as a separate login' : 'save or update this login'}. The page will stay open.`
      : 'Your vault is locked. Enter your master password here to view saved logins for this site.'));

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

    const submit = makeElement('button', 'lv-action', commitCaptureId ? 'Unlock & save login' : 'Unlock & show logins');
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
      submit.textContent = commitCaptureId ? 'Saving securely…' : 'Unlocking…';
      error.textContent = '';
      let response;
      try {
        const request = commitCaptureId
          ? { type: 'localVault:commitPendingCaptureFromPage', masterPassword, site, captureId: commitCaptureId, forceNew }
          : { type: 'localVault:unlockFromPage', masterPassword, site };
        if (requestId) request.requestId = requestId;
        response = await chrome.runtime.sendMessage(request);
      } catch {
        response = null;
      } finally {
        // Do not keep the password in the DOM or local closure after the request.
        masterPassword = '';
        passwordInput.value = '';
      }

      if (!response?.ok && response?.reason === 'ambiguous-match' && commitCaptureId) {
        panel.replaceChildren(
          makeHeader(site),
          makeElement('div', 'lv-note', 'More than one saved login uses this site and username. Nothing was changed; choose whether to save this as a separate login.')
        );
        const separate = makeElement('button', 'lv-action', 'Save as a separate login');
        separate.type = 'button';
        separate.addEventListener('click', () => renderInlineUnlock({
          site, field, requestId, commitCaptureId, forceNew: true, returnToCapture
        }));
        const cancel = makeElement('button', 'lv-action secondary', 'Cancel');
        cancel.type = 'button';
        cancel.addEventListener('click', clearPanel);
        panel.append(separate, cancel);
        placePanel(field);
        return;
      }
      if (!response?.ok) {
        error.textContent = response?.reason === 'unlock-failed'
          ? 'Master password is incorrect, or the vault data could not be verified.'
          : response?.reason === 'route-expired'
            ? 'This login request expired. Focus the login field and try again.'
            : response?.reason === 'capture-expired'
              ? 'This save suggestion expired. Submit the form again to save it.'
              : response?.reason === 'vault-changed'
                ? 'The vault changed while saving. Review this login before retrying.'
                : response?.reason === 'save-failed'
                  ? 'The vault could not be updated. Try again.'
                  : 'Could not complete the request. Check the extension and try again.';
        submit.disabled = false;
        submit.textContent = commitCaptureId ? 'Unlock & save login' : 'Unlock & show logins';
        passwordInput.focus();
        return;
      }

      if (commitCaptureId) {
        const messageText = response.action === 'updated'
          ? `Updated the saved login${response.username ? ` for ${response.username}` : ''}.`
          : response.action === 'alreadySaved'
            ? 'This exact login is already saved. No changes were needed.'
            : `Saved the login${response.username ? ` for ${response.username}` : ''} to your encrypted vault.`;
        panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', messageText));
        placePanel(field);
        window.setTimeout(() => clearPanel(), 2600);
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
    if (commitCaptureId) {
      const cancel = makeElement('button', 'lv-action secondary', 'Back to save prompt');
      cancel.type = 'button';
      cancel.addEventListener('click', () => {
        if (returnToCapture) showPendingCapturePrompt(returnToCapture, field, requestId);
        else clearPanel();
      });
      panel.append(cancel);
    }
    if (candidate && field) addSaveButton(field, candidate);
    panel.append(makeElement('div', 'lv-foot', 'Your master password is sent only to Local Vault’s extension background and is not returned to this website.'));
    if (placePanel(field) && commitCaptureId) passwordInput.focus({ preventScroll: true });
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
    if (!field?.isConnected) return false;
    if (document.activeElement !== field) field.focus({ preventScroll: true });
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    if (setter) setter.call(field, value); else field.value = value;
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function fillCredential(credential, sourceField) {
    if (credential.site !== SITE) return null;
    isFilling = true;
    try {
      const passwordFields = visiblePasswordFields();
      const passwordField = passwordFields.find((field) => !field.value) || passwordFields.find((field) => field === sourceField) || passwordFields[0];
      if (passwordField) {
        const usernameField = findUsernameField(passwordField);
        if (credential.username && usernameField) setFieldValue(usernameField, credential.username);
        if (setFieldValue(passwordField, credential.password)) return 'password';
      } else if (credential.username && sourceField instanceof HTMLInputElement && setFieldValue(sourceField, credential.username)) {
        return 'username';
      }
      return null;
    } finally {
      isFilling = false;
    }
  }

  function showFillResult(result, field) {
    const detail = result === 'password' ? 'Login details filled. Review them before continuing.'
      : result === 'username' ? 'Username / email filled. Continue to the password step, then select this login again.'
        : 'No suitable username, email, mobile, or password field is visible. Focus the next step and select the login again.';
    panel.replaceChildren(makeHeader(SITE), makeElement('div', 'lv-note', detail));
    placePanel(field);
    if (result) window.setTimeout(clearPanel, 2200);
  }

  async function inspectField(field) {
    if (!isPotentialLoginField(field)) return;
    activeTopPickerRequestId = null;
    routedPickerAnchor = null;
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
    showFillResult(fillCredential(selected.credential, field), field);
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
    const requestId = String(message.requestId);
    if (activeTopPickerRequestId !== requestId) return;
    const site = String(message.site).toLowerCase();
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
      const detail = result.filled === 'username'
        ? 'Username / email filled. Continue to the password step, then select this login again.'
        : 'Login details filled. Review them before continuing.';
      panel.replaceChildren(makeHeader(site), makeElement('div', 'lv-note', detail));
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
    if (!field?.isConnected || !isPotentialLoginField(field)) return;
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

  function getCaptureAction(capture) {
    if (capture?.suggestedAction === 'update') return 'Update password';
    if (capture?.suggestedAction === 'save') return 'Save password';
    if (capture?.suggestedAction === 'ambiguous') return 'Save as new login';
    if (capture?.suggestedAction === 'alreadySaved') return 'Already saved';
    return 'Save / update password';
  }

  function getCapturePromptText(capture) {
    const who = capture?.username ? ` for ${capture.username}` : '';
    if (capture?.suggestedAction === 'update') return `A saved login already exists${who}. Update the saved password?`;
    if (capture?.suggestedAction === 'save') return `Save this password${who} in Local Vault?`;
    if (capture?.suggestedAction === 'ambiguous') return `Several saved logins match${who ? ` ${who}` : ' this site'}. Save as a separate login?`;
    if (capture?.suggestedAction === 'alreadySaved') return 'This exact username and password are already saved.';
    return `Save this login${who} or update the existing password if this username is already saved?`;
  }

  async function updatePendingCaptureFromPrompt(capture, requestId, username, password) {
    try {
      return await chrome.runtime.sendMessage({
        type: 'localVault:updatePendingCaptureFromPage',
        captureId: capture.id,
        site: capture.site,
        requestId: requestId || undefined,
        username: String(username || '').slice(0, 1024),
        password: String(password || '').slice(0, 4096)
      });
    } catch {
      return { ok: false, reason: 'extension-unavailable' };
    }
  }

  function renderCapturePrompt(capture, field = null, requestId = null) {
    if (!capture?.id || !capture?.site || Number(capture.expiresAt) <= Date.now()) return;
    if (requestId) activeTopPickerRequestId = requestId;
    else activeField = field;
    ensureUi(field, !field);
    panel.replaceChildren(makeHeader(capture.suggestedAction === 'update' ? 'Update password?' : 'Save password?'));
    panel.append(makeElement('div', 'lv-note', getCapturePromptText(capture)));

    const form = makeElement('form', 'lv-capture-form');
    const usernameLabel = makeElement('label', 'lv-capture-label', 'Username');
    const usernameInput = makeElement('input', 'lv-capture-input');
    usernameInput.type = 'text';
    usernameInput.autocomplete = 'off';
    usernameInput.maxLength = 1024;
    usernameInput.value = String(capture.username || '');
    usernameInput.setAttribute('aria-label', 'Username to save');
    usernameLabel.append(usernameInput);

    const passwordLabel = makeElement('label', 'lv-capture-label', 'Password');
    const passwordRow = makeElement('div', 'lv-capture-password-row');
    const passwordInput = makeElement('input', 'lv-capture-input');
    passwordInput.type = 'password';
    passwordInput.autocomplete = 'new-password';
    passwordInput.maxLength = 4096;
    passwordInput.required = true;
    passwordInput.value = String(capture.password || '');
    passwordInput.setAttribute('aria-label', 'Password to save');
    const toggle = makeElement('button', 'lv-capture-toggle', 'Show');
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      const show = passwordInput.type === 'password';
      passwordInput.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
    });
    passwordRow.append(passwordInput, toggle);
    passwordLabel.append(passwordRow);

    const error = makeElement('div', 'lv-unlock-error');
    error.setAttribute('role', 'status');
    error.setAttribute('aria-live', 'polite');
    const actions = makeElement('div', 'lv-capture-actions');
    const dismiss = makeElement('button', 'lv-action secondary', 'Not now');
    dismiss.type = 'button';
    const commit = makeElement('button', 'lv-action', getCaptureAction(capture));
    commit.type = 'submit';
    if (capture.suggestedAction === 'alreadySaved') {
      commit.disabled = true;
      commit.textContent = 'Already saved';
    }
    actions.append(dismiss, commit);
    form.append(usernameLabel, passwordLabel, error, actions);
    panel.append(form);
    if (capture.passwordNotAvailable) {
      panel.append(makeElement('div', 'lv-foot', 'The pending password was captured before navigation but is not retained in this prompt. Re-enter it above to confirm saving.'));
    } else {
      panel.append(makeElement('div', 'lv-foot', 'Like the browser save prompt, review or edit the username and password before confirming. Nothing is saved until you choose Save or Update.'));
    }
    placePanel(field);

    dismiss.addEventListener('click', async () => {
      if (requestId) {
        await chrome.runtime.sendMessage({ type: 'localVault:clearRoutedPendingCapture', requestId, captureId: capture.id });
        if (activeTopPickerRequestId === requestId) clearPanel();
      } else {
        await chrome.runtime.sendMessage({ type: 'localVault:clearPendingCapture', captureId: capture.id });
        clearPanel();
      }
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (commit.disabled) return;
      if (!passwordInput.value) {
        error.textContent = 'Enter a password before saving.';
        passwordInput.focus();
        return;
      }
      commit.disabled = true;
      dismiss.disabled = true;
      commit.textContent = 'Preparing…';
      error.textContent = '';
      const updateResult = await updatePendingCaptureFromPrompt(capture, requestId, usernameInput.value, passwordInput.value);
      if (!updateResult?.ok) {
        commit.disabled = false;
        dismiss.disabled = false;
        commit.textContent = getCaptureAction(capture);
        error.textContent = updateResult?.reason === 'capture-expired'
          ? 'This save suggestion expired. Submit the login form again.'
          : 'Could not update the save suggestion. Retry or submit the form again.';
        return;
      }
      if (updateResult.alreadySaved) {
        panel.replaceChildren(makeHeader(capture.site), makeElement('div', 'lv-note', 'This exact username and password are already saved.'));
        placePanel(field);
        window.setTimeout(clearPanel, 2200);
        return;
      }
      const updatedCapture = {
        ...capture,
        username: String(usernameInput.value || '').slice(0, 1024),
        password: String(passwordInput.value || '').slice(0, 4096),
        suggestedAction: updateResult.suggestedAction || capture.suggestedAction,
        passwordNotAvailable: false
      };
      if (updatedCapture.suggestedAction === 'ambiguous' && capture.suggestedAction !== 'ambiguous') {
        panel.replaceChildren(
          makeHeader(capture.site),
          makeElement('div', 'lv-note', 'Several saved accounts use this username. Nothing has been changed; confirm saving this as a separate login.')
        );
        const separate = makeElement('button', 'lv-action', 'Save as a separate login');
        separate.type = 'button';
        separate.addEventListener('click', () => renderInlineUnlock({
          site: capture.site, field, requestId, commitCaptureId: capture.id,
          forceNew: true, returnToCapture: updatedCapture
        }));
        const back = makeElement('button', 'lv-action secondary', 'Back to edit details');
        back.type = 'button';
        back.addEventListener('click', () => renderCapturePrompt(updatedCapture, field, requestId));
        panel.append(separate, back);
        placePanel(field);
        return;
      }
      renderInlineUnlock({
        site: capture.site,
        field,
        requestId,
        commitCaptureId: capture.id,
        forceNew: updatedCapture.suggestedAction === 'ambiguous' && capture.suggestedAction === 'ambiguous',
        returnToCapture: updatedCapture
      });
    });
  }

  function showTopFrameSavePrompt(message) {
    if (!IS_TOP_FRAME || !message?.requestId || !message.capture?.id || !message.capture?.site) return;
    const requestId = String(message.requestId);
    activeTopPickerRequestId = requestId;
    routedPickerAnchor = null;
    activeField = null;
    renderCapturePrompt(message.capture, null, requestId);
  }

  function showPendingCapturePrompt(capture, field = null, requestId = null) {
    if (!capture || capture.site !== SITE || Number(capture.expiresAt) <= Date.now()) return;
    renderCapturePrompt(capture, field, requestId);
  }

  async function showPendingForThisPage() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'localVault:getPendingForPage' });
      const capture = response?.captures?.[0];
      if (capture) showPendingCapturePrompt({ ...capture, password: '', passwordNotAvailable: true });
    } catch { /* Pending suggestions are optional. */ }
  }

  document.addEventListener('focusin', (event) => {
    if (isFilling) return;
    const target = event.target;
    if (!isPotentialLoginField(target)) return;
    if (target.type !== 'password' && target.value) lastObservedUsername = target.value;
    requestTopFramePicker(target);
  }, true);

  document.addEventListener('input', (event) => {
    if (isFilling) return;
    const target = event.target;
    if (!isPotentialLoginField(target)) return;
    if (target.type !== 'password' && target.value) lastObservedUsername = target.value;
    clearTimeout(inputTimer);
    inputTimer = window.setTimeout(() => {
      if (document.activeElement === target) requestTopFramePicker(target);
    }, 180);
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
    chrome.runtime.sendMessage({ type: 'localVault:queueCapture', ...candidate })
      .then((response) => {
        if (response?.ok && !response.alreadySaved && IS_TOP_FRAME) {
          showPendingCapturePrompt({ id: response.captureId, site: candidate.site, title: candidate.title, username: candidate.username, password: candidate.password, suggestedAction: response.suggestedAction, expiresAt: Date.now() + 5 * 60 * 1000 }, passwordField);
        }
      }).catch(() => {});
  }, true);

  document.addEventListener('pointerdown', (event) => {
    if (host?.isConnected && !host.contains(event.target)) clearPanel();
  }, true);

  function repositionPicker() {
    if (host?.isConnected && (activeField || routedPickerAnchor)) placePanel(activeField);
  }
  window.addEventListener('resize', repositionPicker, { passive: true });
  window.addEventListener('scroll', repositionPicker, { passive: true, capture: true });
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'localVault:topFramePicker' && IS_TOP_FRAME) {
      const frame = document.activeElement;
      if (!message.requestId || !message.site || !['IFRAME', 'FRAME'].includes(frame?.tagName)) {
        sendResponse({ ok: false });
        return false;
      }
      activeTopPickerRequestId = String(message.requestId);
      activeField = null;
      routedPickerAnchor = frame;
      ensureUi(frame);
      panel.replaceChildren(makeHeader(message.site), makeElement('div', 'lv-note', 'Checking Local Vault…'));
      if (!placePanel(null)) {
        clearPanel();
        sendResponse({ ok: false });
        return false;
      }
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
          !credential || credential.site !== SITE) {
        sendResponse({ ok: false, reason: 'frame-or-site-mismatch' });
        return false;
      }
      const filled = fillCredential(credential, activeField);
      sendResponse(filled ? { ok: true, filled } : { ok: false, reason: 'no-suitable-fields' });
      return false;
    }
    if (message?.type === 'localVault:sessionChanged' && activeField?.isConnected) requestTopFramePicker(activeField);
    return false;
  });

  requestTopFramePicker(document.activeElement);
  showPendingForThisPage();
})();
