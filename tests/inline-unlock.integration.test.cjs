const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const localStore = {};
const sessionStore = {};
let onMessageHandler;
let authListener;
const listeners = [];
const chromeStub = {
  runtime: {
    id: 'inline-unlock-integration',
    getURL: (path = '') => `chrome-extension://inline-unlock-integration/${path}`,
    onMessage: { addListener(callback) { onMessageHandler = callback; } },
    onInstalled: { addListener(callback) { listeners.push(callback); } },
    onStartup: { addListener(callback) { listeners.push(callback); } },
    async openOptionsPage() {},
    async sendMessage() { return { ok: true }; }
  },
  storage: {
    local: {
      async get(key) {
        if (key === null) return { ...localStore };
        if (Array.isArray(key)) return Object.fromEntries(key.filter((item) => item in localStore).map((item) => [item, localStore[item]]));
        return key in localStore ? { [key]: localStore[key] } : {};
      },
      async set(values) { Object.assign(localStore, values); },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete localStore[key]; },
      async setAccessLevel() {}
    },
    session: {
      async setAccessLevel() {},
      async get(key) {
        const keys = Array.isArray(key) ? key : [key];
        return Object.fromEntries(keys.filter((item) => item in sessionStore).map((item) => [item, sessionStore[item]]));
      },
      async set(values) { Object.assign(sessionStore, values); },
      async remove(key) { for (const item of (Array.isArray(key) ? key : [key])) delete sessionStore[item]; }
    }
  },
  tabs: { async sendMessage() { return { ok: true }; } },
  alarms: { create() {}, onAlarm: { addListener(callback) { listeners.push(callback); } } },
  webRequest: { onAuthRequired: { addListener(callback) { authListener = callback; } } }
};

const context = {
  chrome: chromeStub, console, URL, Date, Promise, Array, String, Boolean, Number,
  navigator: { locks: { request: (_name, work) => work() } },
  Uint8Array, TextEncoder, TextDecoder, crypto: webcrypto, btoa, atob, setTimeout, clearTimeout
};
vm.createContext(context);
const coreSource = fs.readFileSync(require.resolve('../vault-core.js'), 'utf8');
vm.runInContext(coreSource, context);
context.importScripts = (file) => {
  assert.equal(file, 'vault-core.js', 'the background imports the same vault decryption implementation');
  vm.runInContext(coreSource, context);
};

async function send(message, sender) {
  return await new Promise((resolve, reject) => {
    try {
      const keepAlive = onMessageHandler(message, sender, resolve);
      assert.equal(keepAlive, true);
    } catch (error) { reject(error); }
  });
}

(async () => {
  const masterPassword = 'integration-master-password';
  const vault = await context.VaultCore.createVault(masterPassword);
  vault.credentials.push(context.VaultCore.makeCredential({
    site: 'example.com', title: 'Integration login', username: 'integration-user', password: 'integration-secret'
  }));
  await context.VaultCore.saveVault(masterPassword, vault);

  vm.runInContext(fs.readFileSync(require.resolve('../background.js'), 'utf8'), context);
  const pageSender = { url: 'https://example.com/login', tab: { id: 9 }, frameId: 0 };
  let response = await send({ type: 'localVault:unlockFromPage', site: 'example.com', masterPassword: 'incorrect-password' }, pageSender);
  assert.equal(response.ok, false);
  assert.equal(response.reason, 'unlock-failed');

  response = await send({ type: 'localVault:unlockFromPage', site: 'example.com', masterPassword }, pageSender);
  assert.deepEqual(JSON.parse(JSON.stringify(response)), { ok: true, unlocked: true });
  assert.equal('credentials' in response, false, 'the decrypted vault is never returned to a content script');

  response = await send({ type: 'localVault:getMatches', site: 'example.com' }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.credentials[0].username, 'integration-user');
  assert.equal('password' in response.credentials[0], false, 'inline unlock is followed by metadata-only matching');

  response = await send({ type: 'localVault:getCredential', site: 'example.com', credentialId: vault.credentials[0].id }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.credential.password, 'integration-secret', 'password is released only through the explicit credential retrieval endpoint');

  // Chrome-style save/update prompt updates a temporary candidate in the background,
  // then commits it with the master password without opening the options page.
  response = await send({
    type: 'localVault:queueCapture', site: 'example.com', title: 'Integration login',
    username: 'integration-user', password: 'updated-integration-secret'
  }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.suggestedAction, 'update', 'existing site+username credentials are classified as an update');
  const updateCaptureId = response.captureId;
  response = await send({
    type: 'localVault:updatePendingCaptureFromPage', site: 'example.com', captureId: updateCaptureId,
    username: 'integration-user', password: 'edited-integration-secret'
  }, pageSender);
  assert.equal(response.ok, true, 'the inline save prompt can edit candidate values before saving');
  response = await send({
    type: 'localVault:commitPendingCaptureFromPage', site: 'example.com', captureId: updateCaptureId,
    masterPassword
  }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.action, 'updated', 'confirming Update changes the existing entry, not a duplicate');
  const finalPayload = await context.VaultCore.unlockVault(masterPassword);
  assert.equal(finalPayload.credentials.find((item) => item.username === 'integration-user').password, 'edited-integration-secret');

  response = await send({
    type: 'localVault:queueCapture', site: 'example.com', title: 'New integration login',
    username: 'new-integration-user', password: 'new-integration-secret'
  }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.suggestedAction, 'save', 'a username not already stored is classified as Save');
  const newCaptureId = response.captureId;
  response = await send({
    type: 'localVault:commitPendingCaptureFromPage', site: 'example.com', captureId: newCaptureId, masterPassword
  }, pageSender);
  assert.equal(response.ok, true);
  assert.equal(response.action, 'saved', 'confirming Save creates a new credential entry');
  const savedPayload = await context.VaultCore.unlockVault(masterPassword);
  assert.equal(savedPayload.credentials.some((item) => item.username === 'new-integration-user' && item.password === 'new-integration-secret'), true);

  console.log('Local Vault encrypted save/update integration checks passed.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
