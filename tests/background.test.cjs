const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const sessionStore = {};
let onMessageHandler;
let alarmHandler;
const listeners = [];
let authListener;
const tabMessages = [];
let topFramePickerFits = true;
let timeOffset = 0;
let pauseSessionWrite;
const sessionWrites = [];
class TestDate extends Date {
  static now() { return Date.now() + timeOffset; }
}
const chromeStub = {
  runtime: {
    id: 'test-extension-id',
    getURL: (path = '') => `chrome-extension://test-extension-id/${path}`,
    onMessage: { addListener(callback) { onMessageHandler = callback; } },
    onInstalled: { addListener(callback) { listeners.push(callback); } },
    onStartup: { addListener(callback) { listeners.push(callback); } },
    async openOptionsPage() {},
    async sendMessage() { return { ok: true }; }
  },
  storage: {
    session: {
      async setAccessLevel() {},
      async get(key) {
        const keys = Array.isArray(key) ? key : [key];
        return Object.fromEntries(keys.filter((item) => item in sessionStore).map((item) => [item, sessionStore[item]]));
      },
      async set(value) {
        sessionWrites.push(Object.keys(value));
        if (pauseSessionWrite) {
          const pause = pauseSessionWrite;
          pauseSessionWrite = null;
          await pause();
        }
        Object.assign(sessionStore, value);
      },
      async remove(key) { for (const item of (Array.isArray(key) ? key : [key])) delete sessionStore[item]; }
    }
  },
  tabs: {
    async get(tabId) {
      const fixed = { 55: { id: 55, url: 'http://172.27.2.72:11119/' }, 56: { id: 56, url: 'http://172.27.2.72:11118/' } };
      if (!fixed[tabId]) throw new Error('No such tab');
      return fixed[tabId];
    },
    async sendMessage(tabId, message, options) {
      tabMessages.push({ tabId, message, options });
      if (message.type === 'localVault:topFramePicker') return { ok: topFramePickerFits };
      if (message.type === 'localVault:fillIntoFrame') return { ok: true, filled: 'username' };
      return { ok: true };
    }
  },
  alarms: {
    create() {},
    onAlarm: { addListener(callback) { alarmHandler = callback; } }
  },
  webRequest: { onAuthRequired: { addListener(callback, filter, extra) { authListener = callback; } } }
};

let persistedVault = { version: 1, credentials: [
  { id: 'page-unlock-1', site: 'example.com', title: 'Inline Work', username: 'inline-user', password: 'inline-secret', notes: '', authType: 'form', autoBasicAuth: false, createdAt: '2026-01-01T00:00:00.000Z' },
  { id: 'page-unlock-basic', site: 'example.com', title: 'Basic', username: 'basic-user', password: 'basic-secret', notes: '', authType: 'basic', autoBasicAuth: true, createdAt: '2026-01-01T00:00:00.000Z' }
] };
let generatedCredentialId = 0;
const context = {
  chrome: chromeStub, console, URL, Date: TestDate, Promise, Array, String, Boolean, Number, crypto: require('node:crypto'),
  VaultCore: {
    async unlockVault(password) {
      if (password !== 'correct-master-password') throw new Error('Unable to unlock');
      return JSON.parse(JSON.stringify(persistedVault));
    },
    makeCredential(fields) {
      const site = String(fields.site || '').toLowerCase();
      if (!site || !String(fields.password || '')) throw new Error('Invalid credential');
      return {
        id: fields.id || `popup-created-${++generatedCredentialId}`, site,
        title: String(fields.title || ''), username: String(fields.username || ''), password: String(fields.password || ''),
        notes: String(fields.notes || ''), authType: fields.authType === 'basic' ? 'basic' : 'form',
        autoBasicAuth: fields.autoBasicAuth === true,
        createdAt: fields.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString()
      };
    },
    async saveVault(password, payload) {
      if (password !== 'correct-master-password') throw new Error('Wrong master password');
      persistedVault = JSON.parse(JSON.stringify(payload));
    }
  }
};
vm.createContext(context);
vm.runInContext(fs.readFileSync(require.resolve('../background.js'), 'utf8'), context);

function send(message, sender) {
  return new Promise((resolve, reject) => {
    try {
      const keepAlive = onMessageHandler(message, sender, resolve);
      assert.equal(keepAlive, true);
    } catch (error) { reject(error); }
  });
}

(async () => {
  const extensionSender = { url: 'chrome-extension://test-extension-id/options.html' };
  const pageSender = { url: 'https://example.com/login', tab: { id: 1 }, frameId: 0 };
  const data = [{ id: '1', site: 'example.com', title: 'Work', username: 'riyaz@example.com', password: 'secret' }];
  let response = await send({ type: 'localVault:unlockFromPage', site: 'evil.example', masterPassword: 'correct-master-password' }, pageSender);
  assert.equal(response.ok, false, 'page unlock cannot target a different site');
  response = await send({ type: 'localVault:unlockFromPage', site: 'example.com', masterPassword: 'wrong-password' }, pageSender);
  assert.equal(response.ok, false, 'a wrong master password is rejected');
  assert.equal(response.reason, 'unlock-failed');
  response = await send({ type: 'localVault:unlockFromPage', site: 'example.com', masterPassword: 'correct-master-password' }, pageSender);
  assert.equal(response.ok, true, 'a page can unlock only by supplying the valid master password in the isolated picker');
  assert.equal('credentials' in response, false, 'page unlock success never includes the decrypted vault');
  response = await send({ type: 'localVault:getMatches', site: 'example.com' }, pageSender);
  assert.equal(response.ok, true, 'inline unlock activates the normal credential-matching flow');
  assert.equal(response.credentials[0].username, 'inline-user');
  const writesBeforeTouch = sessionWrites.length;
  assert.equal((await send({ type: 'localVault:touchSession' }, extensionSender)).ok, true);
  assert.equal(sessionWrites.length, writesBeforeTouch, 'rapid activity does not write to storage');
  timeOffset = 11_000;
  let beginWrite;
  let resumeWrite;
  const writing = new Promise((resolve) => { beginWrite = resolve; });
  pauseSessionWrite = () => new Promise((resolve) => { resumeWrite = resolve; beginWrite(); });
  const touching = send({ type: 'localVault:touchSession' }, extensionSender);
  await writing;
  const locking = send({ type: 'localVault:lockSession' }, extensionSender);
  resumeWrite();
  assert.equal((await touching).ok, true);
  assert.equal((await locking).ok, true);
  assert.deepEqual(Array.from(sessionWrites.at(-1)), ['localVaultSessionActivityAt'], 'activity never rewrites credentials');
  assert.equal((await send({ type: 'localVault:getSessionStatus' }, extensionSender)).unlocked, false, 'Lock wins over an in-flight touch');
  timeOffset = 0;
  assert.equal((await send({ type: 'localVault:setSession', credentials: data }, extensionSender)).ok, true);

  response = await send({ type: 'localVault:getMatches', site: 'example.com' }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.credentials.length, 1);
  assert.equal(response.credentials[0].username, 'riyaz@example.com');
  assert.equal('password' in response.credentials[0], false, 'discovery returns metadata only, never passwords');

  response = await send({ type: 'localVault:getCredential', site: 'example.com', credentialId: '1' }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.credential.password, 'secret', 'only an explicitly selected credential is returned');
  const childSender = { url: 'https://example.com/embed/login', tab: { id: 42 }, frameId: 7 };
  const topSender = { url: 'https://chatgpt.com/', tab: { id: 42 }, frameId: 0 };
  const frameRequestId = 'a1b2c3d4-1111-4222-8333-1234567890ab';
  response = await send({
    type: 'localVault:requestTopFramePicker', requestId: frameRequestId, site: 'example.com', fieldType: 'password', secure: true
  }, childSender);
  assert.equal(response.ok, true, 'an embedded login frame can ask the main frame to show the picker');
  assert.equal(tabMessages.at(-1).tabId, 42);
  assert.equal(tabMessages.at(-1).options.frameId, 0, 'picker UI is sent to the top-level document');
  assert.equal(tabMessages.at(-1).message.type, 'localVault:topFramePicker');
  response = await send({ type: 'localVault:getRoutedMatches', requestId: frameRequestId }, topSender);
  assert.equal(response.ok, true, 'the top-frame picker can retrieve only metadata for its authorized child frame');
  assert.equal(response.credentials.length, 1);
  assert.equal('password' in response.credentials[0], false);
  response = await send({ type: 'localVault:fillRoutedCredential', requestId: frameRequestId, credentialId: '1' }, topSender);
  assert.equal(response.ok, true, 'a selected credential is relayed to the original requesting frame');
  assert.equal(response.filled, 'username', 'the top frame knows whether to show the next-step message');
  assert.equal(tabMessages.at(-1).options.frameId, 7, 'credential filling targets only the frame that asked for it');
  assert.equal(tabMessages.at(-1).message.credential.password, 'secret');
  response = await send({ type: 'localVault:getRoutedMatches', requestId: frameRequestId }, { ...topSender, tab: { id: 43 } });
  assert.equal(response.ok, false, 'a different tab cannot reuse a frame route token');
  topFramePickerFits = false;
  const fallbackRequestId = 'a1b2c3d4-1111-4222-8333-1234567890ac';
  response = await send({
    type: 'localVault:requestTopFramePicker', requestId: fallbackRequestId, site: 'example.com', fieldType: 'password'
  }, childSender);
  assert.equal(response.ok, false, 'an embedded frame can fall back to its own picker when the top frame cannot place it');
  response = await send({ type: 'localVault:getRoutedMatches', requestId: fallbackRequestId }, topSender);
  assert.equal(response.reason, 'route-expired', 'the rejected top-frame picker leaves no usable route');
  topFramePickerFits = true;
  response = await send({
    type: 'localVault:requestTopFramePicker', requestId: 'invalid', site: 'evil.example'
  }, childSender);
  assert.equal(response.ok, false, 'a frame cannot request credentials for a different site');

  response = await send({ type: 'localVault:getCredential', site: 'evil.example', credentialId: '1' }, pageSender);
  assert.equal(response.ok, false, 'credential retrieval is bound to the sender origin');
  response = await send({ type: 'localVault:getCredential', site: 'example.com', credentialId: 'not-saved' }, pageSender);
  assert.equal(response.ok, false, 'only saved credential ids can be retrieved');

  response = await send({ type: 'localVault:getMatches', site: 'evil.example' }, pageSender);
  assert.equal(response.ok, false, 'the requesting page cannot select a different site');
  assert.equal(response.locked, false, 'a site mismatch is distinct from a locked vault');
  assert.equal(response.reason, 'site-mismatch');

  response = await send({ type: 'localVault:setSession', credentials: data }, pageSender);
  assert.equal(response.ok, false, 'page scripts cannot populate the unlocked session');

  const authCredentials = [
    ...data,
    { id: 'basic-1', site: 'example.com', title: 'Basic portal', username: 'basic-user', password: 'basic-secret', authType: 'basic', autoBasicAuth: true, allowInsecureHttpBasicAuth: false }
  ];
  assert.equal((await send({ type: 'localVault:setSession', credentials: authCredentials }, extensionSender)).ok, true);
  response = await send({ type: 'localVault:getSessionStatus', site: 'example.com' }, extensionSender);
  assert.equal(response.ok, true);
  assert.equal(response.unlocked, true, 'trusted popup can resume the existing unlocked session');
  assert.equal(response.credentials.some((item) => item.id === 'basic-1'), true, 'session resume lists Basic Auth entry metadata');
  assert.equal(response.credentials.some((item) => 'password' in item), false, 'session resume metadata must not include passwords');
  response = await send({ type: 'localVault:getSessionStatus', site: 'example.com' }, pageSender);
  assert.equal(response.ok, false, 'webpages cannot query the trusted popup session status');
  response = await send({ type: 'localVault:getSessionCredentialForExtension', site: 'example.com', credentialId: 'basic-1' }, extensionSender);
  assert.equal(response.ok, true, 'trusted popup may request one explicitly selected credential');
  assert.equal(response.credential.password, 'basic-secret');
  response = await send({ type: 'localVault:getSessionCredentialForExtension', site: 'evil.example', credentialId: 'basic-1' }, extensionSender);
  assert.equal(response.ok, false, 'selected-credential retrieval remains exact-site scoped');
  response = await send({ type: 'localVault:getSessionCredentialForExtension', site: 'example.com', credentialId: 'basic-1' }, pageSender);
  assert.equal(response.ok, false, 'webpages cannot retrieve selected credentials through the popup endpoint');
  response = await send({ type: 'localVault:getMatches', site: 'example.com' }, pageSender);
  assert.equal(response.credentials.length, 2, 'all saved site credentials are eligible for ordinary website form matching regardless of legacy login-type metadata');

  let authResult;
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-1', url: 'https://example.com/private' }, (value) => { authResult = value; });
  assert.equal(JSON.stringify(authResult), JSON.stringify({ authCredentials: { username: 'basic-user', password: 'basic-secret' } }), 'explicit Basic Auth behavior is independent of the legacy authType field');
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-cleartext', tabId: 1, url: 'http://example.com/private' }, (value) => { authResult = value; });
  assert.deepEqual(JSON.parse(JSON.stringify(authResult)), { authCredentials: { username: 'basic-user', password: 'basic-secret' } }, 'the single Automatic Basic Auth option applies to matching HTTP and HTTPS challenges');
  const optedHttpCredential = [{ id: 'lab-basic', site: '172.27.2.72:11119', title: 'Lab Basic', username: 'zmi_user', password: 'lab-secret', authType: 'form', autoBasicAuth: true, allowInsecureHttpBasicAuth: true }];
  assert.equal((await send({ type: 'localVault:setSession', credentials: optedHttpCredential }, extensionSender)).ok, true);
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-http-opt-in', tabId: 55, url: 'http://172.27.2.72:11119/' }, (value) => { authResult = value; });
  assert.deepEqual(JSON.parse(JSON.stringify(authResult)), { authCredentials: { username: 'zmi_user', password: 'lab-secret' } }, 'a normal saved website login can be explicitly enabled for Basic Auth without changing its login type');
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-http-other-port', tabId: 56, url: 'http://172.27.2.72:11118/' }, (value) => { authResult = value; });
  assert.equal(JSON.stringify(authResult), '{}', 'HTTP Basic Auth opt-in does not permit another port');
  const manualBasicCredential = [{ id: 'manual-basic', site: '172.27.2.72:11119', title: 'Manual Basic', username: 'zmi_user', password: 'manual-secret', autoBasicAuth: false }];
  assert.equal((await send({ type: 'localVault:setSession', credentials: manualBasicCredential }, extensionSender)).ok, true);
  response = await send({ type: 'localVault:armOneShotBasicAuth', credentialId: 'manual-basic', site: '172.27.2.72:11119', tabId: 55 }, extensionSender);
  assert.equal(response.ok, true, 'trusted popup can arm a one-time, explicitly selected Basic Auth login');
  response = await send({ type: 'localVault:armOneShotBasicAuth', credentialId: 'manual-basic', site: '172.27.2.72:11119', tabId: 55 }, pageSender);
  assert.equal(response.ok, false, 'webpages cannot arm one-time Basic Auth credentials');
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-one-shot-http', tabId: 55, url: 'http://172.27.2.72:11119/' }, (value) => { authResult = value; });
  assert.deepEqual(JSON.parse(JSON.stringify(authResult)), { authCredentials: { username: 'zmi_user', password: 'manual-secret' } }, 'one-shot auth works on HTTP without changing the saved automatic-auth setting');
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-one-shot-consumed', tabId: 55, url: 'http://172.27.2.72:11119/' }, (value) => { authResult = value; });
  assert.equal(JSON.stringify(authResult), '{}', 'one-shot Basic Auth credential is consumed after one challenge');
  assert.equal((await send({ type: 'localVault:setSession', credentials: authCredentials }, extensionSender)).ok, true);
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-1', url: 'https://example.com/private' }, (value) => { authResult = value; });
  assert.equal(JSON.stringify(authResult), '{}', 'a second challenge for a request must not loop by re-sending bad credentials');

  const duplicate = await send({
    type: 'localVault:queueCapture', site: 'example.com', title: 'Sign in', username: 'riyaz@example.com', password: 'secret'
  }, pageSender);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.alreadySaved, true, 'the background deduplicates exact credentials without disclosing stored passwords');

  const pending = await send({
    type: 'localVault:queueCapture', site: 'example.com', title: 'Register', username: 'new-user', password: 'new-secret'
  }, pageSender);
  assert.equal(pending.ok, true);
  response = await send({ type: 'localVault:getPendingForPage' }, pageSender);
  assert.equal(response.captures.length, 1);
  assert.equal(response.captures[0].username, 'new-user');
  assert.equal('password' in response.captures[0], false, 'page content scripts must not receive pending candidate passwords from background storage');
  response = await send({ type: 'localVault:getPendingCaptures' }, extensionSender);
  assert.equal(response.captures[0].password, 'new-secret', 'trusted extension manager can access the temporary candidate');
  assert.equal((await send({ type: 'localVault:clearPendingCapture', captureId: pending.captureId }, pageSender)).ok, true, 'a page may dismiss only its own pending suggestion');
  response = await send({ type: 'localVault:getPendingCaptures' }, extensionSender);
  assert.equal(response.captures.length, 0, 'dismissed suggestion is cleared');

  const childCapture = await send({
    type: 'localVault:queueCapture', site: 'example.com', title: 'Embedded Register', username: 'iframe-user', password: 'iframe-secret'
  }, childSender);
  assert.equal(childCapture.ok, true, 'embedded signup can create a pending save suggestion');
  assert.equal(tabMessages.at(-1).message.type, 'localVault:topFrameSavePrompt', 'signup save prompt is displayed in the top-level page');
  const saveRouteId = tabMessages.at(-1).message.requestId;
  response = await send({ type: 'localVault:fillRoutedCredential', requestId: saveRouteId, credentialId: '1' }, topSender);
  assert.equal(response.ok, false, 'a save-prompt route cannot be reused to retrieve a password');
  assert.equal(tabMessages.at(-1).message.capture.password, 'iframe-secret', 'the top-frame isolated extension UI receives the candidate needed for an editable save prompt');
  response = await send({
    type: 'localVault:updatePendingCaptureFromPage', requestId: saveRouteId, captureId: childCapture.captureId,
    site: 'example.com', username: 'iframe-user-edited', password: 'iframe-secret-edited'
  }, topSender);
  assert.equal(response.ok, true, 'the inline save prompt can edit a routed iframe candidate without opening a manager page');
  response = await send({ type: 'localVault:getPendingCaptures' }, extensionSender);
  assert.equal(response.captures[0].username, 'iframe-user-edited');
  assert.equal(response.captures[0].password, 'iframe-secret-edited');
  response = await send({
    type: 'localVault:clearRoutedPendingCapture', requestId: saveRouteId, captureId: childCapture.captureId
  }, topSender);
  assert.equal(response.ok, true, 'top-level save prompt can dismiss the correct embedded signup suggestion');
  response = await send({ type: 'localVault:getPendingCaptures' }, extensionSender);
  assert.equal(response.captures.length, 0, 'routed save suggestion is cleared after dismissal');

  response = await send({ type: 'localVault:queueCapture', site: 'evil.example', username: 'x', password: 'secret' }, pageSender);
  assert.equal(response.ok, false, 'a page cannot queue a credential for another site');

  const multipleBasics = [
    { id: 'basic-1', site: 'example.com', username: 'basic-user', password: 'basic-secret', authType: 'form', autoBasicAuth: true },
    { id: 'basic-2', site: 'example.com', username: 'other-user', password: 'other-secret', authType: 'basic', autoBasicAuth: true }
  ];
  assert.equal((await send({ type: 'localVault:setSession', credentials: multipleBasics }, extensionSender)).ok, true);
  await authListener({ isProxy: false, scheme: 'basic', requestId: 'auth-2', url: 'https://example.com/private' }, (value) => { authResult = value; });
  assert.equal(JSON.stringify(authResult), '{}', 'ambiguous Basic Auth entries must not be selected automatically');

  assert.equal((await send({ type: 'localVault:lockSession' }, extensionSender)).ok, true);
  response = await send({ type: 'localVault:getMatches', site: 'example.com' }, pageSender);
  assert.equal(response.ok, false);
  assert.equal(response.locked, true);

  const unlockRouteId = 'c2d3e4f5-1111-4222-8333-1234567890ab';
  response = await send({
    type: 'localVault:requestTopFramePicker', requestId: unlockRouteId, site: 'example.com', fieldType: 'password', secure: true
  }, childSender);
  assert.equal(response.ok, true, 'a fresh frame request creates a valid picker route');
  response = await send({
    type: 'localVault:unlockFromPage', site: 'example.com', requestId: unlockRouteId,
    masterPassword: 'correct-master-password'
  }, topSender);
  assert.equal(response.ok, true, 'the top-frame picker can unlock through the short-lived embedded-frame route');
  response = await send({ type: 'localVault:getRoutedMatches', requestId: unlockRouteId }, topSender);
  assert.equal(response.ok, true, 'routed credential labels become available immediately after inline unlock');
  assert.equal(response.credentials.some((item) => 'password' in item), false, 'routed matching still returns labels only');
  response = await send({
    type: 'localVault:unlockFromPage', site: 'evil.example', requestId: unlockRouteId,
    masterPassword: 'correct-master-password'
  }, topSender);
  assert.equal(response.ok, false, 'a route token cannot be used to unlock for a different site');

  response = await send({
    type: 'localVault:saveCredentialFromPopup', masterPassword: 'wrong-password', editingId: 'page-unlock-1',
    credential: { site: 'example.com', username: 'inline-user', password: 'bad-attempt' }
  }, extensionSender);
  assert.equal(response.ok, false, 'popup edits reject an incorrect master password');
  response = await send({
    type: 'localVault:saveCredentialFromPopup', masterPassword: 'correct-master-password', editingId: 'page-unlock-1',
    credential: { site: 'example.com', title: 'Inline Work', username: 'inline-user', password: 'updated-inline-secret', notes: 'updated note', autoBasicAuth: false }
  }, extensionSender);
  assert.equal(response.ok, true, 'trusted popup can edit and encrypt a saved credential without navigating to the manager');
  assert.equal(response.action, 'updated');
  assert.equal('password' in response, false, 'popup save response never returns plaintext credentials');
  assert.equal(persistedVault.credentials.find((item) => item.id === 'page-unlock-1').password, 'updated-inline-secret');
  assert.equal(persistedVault.credentials.find((item) => item.id === 'page-unlock-1').notes, 'updated note');
  response = await send({
    type: 'localVault:saveCredentialFromPopup', masterPassword: 'correct-master-password', editingId: '',
    credential: { site: 'example.com', title: 'Popup Added', username: 'new-popup-user', password: 'new-popup-secret', notes: '', autoBasicAuth: false }
  }, extensionSender);
  assert.equal(response.ok, true, 'trusted popup can add and encrypt a new credential');
  assert.equal(response.action, 'saved');
  assert.equal(persistedVault.credentials.some((item) => item.username === 'new-popup-user' && item.password === 'new-popup-secret'), true);
  response = await send({
    type: 'localVault:saveCredentialFromPopup', masterPassword: 'correct-master-password', editingId: '',
    credential: { site: 'example.com', username: 'bad-web-user', password: 'web-attempt' }
  }, pageSender);
  assert.equal(response.ok, false, 'webpages cannot add/edit vault entries through the popup save handler');

  console.log('All Local Vault background session and Basic Auth tests passed.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
