/* Local Vault background worker. The content script receives matching credential metadata first;
   only a clicked credential is returned to that isolated context, scoped to the exact origin. */
'use strict';

// Reuse the same authenticated vault decryption code used by the extension manager.
if (typeof importScripts === 'function') importScripts('vault-core.js');

const SESSION_KEY = 'localVaultUnlockedSession';
const CAPTURES_KEY = 'localVaultPendingCaptures';
const SELECTED_CAPTURE_KEY = 'localVaultSelectedCapture';
const FRAME_ROUTES_KEY = 'localVaultFrameRoutes';
const FRAME_ROUTE_TTL_MS = 2 * 60 * 1000;
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const CAPTURE_TTL_MS = 5 * 60 * 1000;
const authAttempts = new Map();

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

async function clearSession() {
  if (chrome.storage.session) await chrome.storage.session.remove(SESSION_KEY);
}

async function getActiveSession({ touch = true } = {}) {
  if (!chrome.storage.session) return null;
  const stored = await chrome.storage.session.get(SESSION_KEY);
  const session = stored[SESSION_KEY];
  if (!session || !Array.isArray(session.credentials)) return null;
  const lastActivityAt = Number(session.lastActivityAt || 0);
  if (!lastActivityAt || Date.now() - lastActivityAt >= IDLE_TIMEOUT_MS) {
    await clearSession();
    return null;
  }
  if (touch) {
    session.lastActivityAt = Date.now();
    await chrome.storage.session.set({ [SESSION_KEY]: session });
  }
  return session;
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
    await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
    return true;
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
    const safeCredentials = payload.credentials
      .filter((item) => item && typeof item.site === 'string' && typeof item.password === 'string')
      .map((item) => ({
        id: String(item.id || ''),
        site: String(item.site || '').toLowerCase(),
        title: String(item.title || ''),
        username: String(item.username || ''),
        password: String(item.password || ''),
        authType: item.authType === 'basic' ? 'basic' : 'form',
        allowInsecureHttpBasicAuth: item.allowInsecureHttpBasicAuth === true
      }));
    await chrome.storage.session.set({ [SESSION_KEY]: { credentials: safeCredentials, lastActivityAt: Date.now() } });
    // Only a boolean success leaves the background; decrypted credentials stay here.
    return { ok: true, unlocked: true };
  }

  if (message.type === 'localVault:setSession') {
    if (!isExtensionPage(sender)) return { ok: false, reason: 'not-authorized' };
    if (!chrome.storage.session) return { ok: false, reason: 'session-storage-unavailable' };
    const credentials = Array.isArray(message.credentials) ? message.credentials : [];
    const safeCredentials = credentials.filter((item) => item && typeof item.site === 'string' && typeof item.password === 'string')
      .map((item) => ({
        id: String(item.id || ''),
        site: String(item.site || '').toLowerCase(),
        title: String(item.title || ''),
        username: String(item.username || ''),
        password: String(item.password || ''),
        authType: item.authType === 'basic' ? 'basic' : 'form',
        allowInsecureHttpBasicAuth: item.allowInsecureHttpBasicAuth === true
      }));
    await chrome.storage.session.set({ [SESSION_KEY]: { credentials: safeCredentials, lastActivityAt: Date.now() } });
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
        allowInsecureHttpBasicAuth: item.allowInsecureHttpBasicAuth === true,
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
      .filter((item) => item.site === route.site && item.authType !== 'basic')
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
      item.id === credentialId && item.site === route.site && item.authType !== 'basic');
    if (!credential) return { ok: false, reason: 'credential-not-found' };
    try {
      const result = await chrome.tabs.sendMessage(route.tabId, {
        type: 'localVault:fillIntoFrame', requestId: route.id,
        credential: {
          id: credential.id, site: credential.site, title: credential.title,
          username: credential.username, password: credential.password, authType: credential.authType
        }
      }, { frameId: route.frameId });
      return result?.ok ? { ok: true } : { ok: false, reason: result?.reason || 'fill-failed' };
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

  if (message.type === 'localVault:openRoutedPendingCapture') {
    const route = await getAuthorizedFrameRoute(message.requestId, sender, 0);
    const captureId = String(message.captureId || '');
    if (!route || route.kind !== 'save' || route.captureId !== captureId) return { ok: false, reason: 'route-expired' };
    const capture = (await getPendingCaptures()).find((item) => item.id === captureId && item.site === route.site);
    if (!capture) return { ok: false, reason: 'capture-expired' };
    await chrome.storage.session.set({ [SELECTED_CAPTURE_KEY]: capture.id });
    await chrome.runtime.openOptionsPage();
    chrome.runtime.sendMessage({ type: 'localVault:pendingCaptureQueued' }).catch(() => {});
    return { ok: true };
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
      .filter((item) => item && typeof item === 'object' && item.site === requestedSite && item.authType !== 'basic')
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
      item.id === credentialId && item.site === requestedSite && item.authType !== 'basic');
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
    if (active && active.credentials.some((item) =>
      item.site === pageUrl.host.toLowerCase() && item.authType !== 'basic' &&
      item.username === username && item.password === password)) {
      return { ok: true, alreadySaved: true };
    }
    const captures = await getPendingCaptures();
    const capture = {
      id: crypto.randomUUID(),
      site: pageUrl.host.toLowerCase(),
      title: String(message.title || pageUrl.hostname).slice(0, 160),
      username,
      password,
      authType: 'form',
      createdAt: Date.now(),
      expiresAt: Date.now() + CAPTURE_TTL_MS
    };
    // Deduplicate simultaneous submit/input notifications for the same site and username.
    const kept = captures.filter((item) => !(item.site === capture.site && item.username === capture.username));
    kept.unshift(capture);
    await chrome.storage.session.set({ [CAPTURES_KEY]: kept.slice(0, 10) });
    if (message.openManager !== true && Number.isInteger(sender?.frameId) && sender.frameId > 0 &&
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
        capture: { id: capture.id, site: capture.site, title: capture.title, username: capture.username,
          createdAt: capture.createdAt, expiresAt: capture.expiresAt }
      });
    }
    if (message.openManager === true) {
      await chrome.storage.session.set({ [SELECTED_CAPTURE_KEY]: capture.id });
      await chrome.runtime.openOptionsPage();
      chrome.runtime.sendMessage({ type: 'localVault:pendingCaptureQueued' }).catch(() => {});
    }
    return { ok: true, captureId: capture.id };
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

  if (message.type === 'localVault:openPendingCapture') {
    const pageUrl = parseWebUrl(sender?.url);
    if (!pageUrl) return { ok: false };
    const captures = await getPendingCaptures();
    const capture = captures.find((item) => item.id === message.captureId && item.site === pageUrl.host.toLowerCase());
    if (!capture) return { ok: false, reason: 'capture-expired' };
    await chrome.storage.session.set({ [SELECTED_CAPTURE_KEY]: capture.id });
    await chrome.runtime.openOptionsPage();
    chrome.runtime.sendMessage({ type: 'localVault:pendingCaptureQueued' }).catch(() => {});
    return { ok: true };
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
    if (requestId && authAttempts.has(requestId)) {
      // A credential was already tried. Keep the guard for this request so a bad password cannot loop.
      callback({});
      return;
    }
    const url = parseWebUrl(details.url);
    if (!url) { callback({}); return; }
    const session = await getActiveSession();
    if (!session) { callback({}); return; }
    const matches = session.credentials.filter((item) => item.authType === 'basic' && item.site === url.host.toLowerCase());
    // Never guess between multiple Basic Auth entries for the same origin.
    if (matches.length !== 1) { callback({}); return; }
    // Basic Auth over HTTP is plaintext on the wire. New Basic Auth records default to
    // enabled per the user's preference; any saved record with this flag false stays blocked.
    if (url.protocol === 'http:' && matches[0].allowInsecureHttpBasicAuth !== true) { callback({}); return; }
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
