const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const store = { 'old-intranet.local:8000': { username: 'legacy-user', password: 'legacy-secret' } };
const chrome = {
  storage: {
    local: {
      async get(key) {
        if (key === null) return { ...store };
        if (Array.isArray(key)) return Object.fromEntries(key.filter((k) => k in store).map((k) => [k, store[k]]));
        return key in store ? { [key]: store[key] } : {};
      },
      async set(values) { Object.assign(store, values); },
      async remove(keys) { for (const key of (Array.isArray(keys) ? keys : [keys])) delete store[key]; },
      async setAccessLevel() {}
    }
  }
};
let vaultWrites = Promise.resolve();
const navigator = globalThis.navigator?.locks ? globalThis.navigator : {
  locks: { request(_name, work) {
    const result = vaultWrites.then(work);
    vaultWrites = result.then(() => undefined, () => undefined);
    return result;
  } }
};
let derivations = 0;
const crypto = {
  getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
  subtle: {
    importKey: webcrypto.subtle.importKey.bind(webcrypto.subtle),
    encrypt: webcrypto.subtle.encrypt.bind(webcrypto.subtle),
    decrypt: webcrypto.subtle.decrypt.bind(webcrypto.subtle),
    deriveKey(...args) { derivations++; return webcrypto.subtle.deriveKey(...args); }
  }
};
const source = fs.readFileSync(require.resolve('../vault-core.js'), 'utf8');
function openVaultContext() {
  const context = { chrome, navigator, crypto, URL, TextEncoder, TextDecoder, btoa, atob };
  vm.runInNewContext(source, context);
  return context.VaultCore;
}
const Vault = openVaultContext();

(async () => {
  await assert.rejects(() => Vault.createVault('abc'), /at least 4 characters/);
  await Vault.createVault('a1!b');
  assert.equal(await Vault.hasVault(), true, 'four-character mixed master passwords are accepted without a letters-only restriction');
  await chrome.storage.local.remove('localVaultEncrypted');
  store['old-intranet.local:8000'] = { username: 'legacy-user', password: 'legacy-secret' };
  await Vault.createVault('a-long-test-master-password');
  assert.equal(await Vault.hasVault(), true);
  const migrated = await Vault.unlockVault('a-long-test-master-password');
  assert.equal(migrated.credentials.length, 1);
  assert.equal(migrated.credentials[0].site, 'old-intranet.local:8000');
  assert.equal(migrated.credentials[0].password, 'legacy-secret');
  assert.equal('old-intranet.local:8000' in store, false, 'plaintext legacy record should be removed after migration');
  assert.equal(JSON.stringify(store.localVaultEncrypted).includes('legacy-secret'), false, 'stored vault envelope should not expose plaintext');
  await assert.rejects(() => Vault.unlockVault('wrong-password'), /Unable to unlock/);

  const credential = Vault.makeCredential({
    title: 'Admin, "prod"',
    site: 'http://192.168.1.10:8080/admin/login',
    username: 'riyaz@example.com',
    password: 'line1,\"line2\"\nline3',
    notes: 'first line\nsecond line'
  });
  assert.equal(credential.site, '192.168.1.10:8080');
  const payload = await Vault.unlockVault('a-long-test-master-password');
  payload.credentials.push(credential);
  await assert.rejects(() => Vault.saveVault('wrong-password', payload), /Unable to unlock/);
  assert.equal((await Vault.unlockVault('a-long-test-master-password')).credentials.length, 1, 'wrong password must not overwrite the valid vault');
  const derivationsBeforeSave = derivations;
  await Vault.saveVault('a-long-test-master-password', payload);
  assert.equal(derivations - derivationsBeforeSave, 1, 'saving verifies and reuses the current key');
  await assert.rejects(Vault.saveVault('a-long-test-master-password', migrated), { code: 'vault-changed' });
  await assert.rejects(Vault.changeMasterPassword('a-long-test-master-password', 'unused-password', migrated), { code: 'vault-changed' });
  const reread = await Vault.unlockVault('a-long-test-master-password');
  assert.equal(reread.credentials.length, 2);
  assert.equal(reread.credentials.find((item) => item.id === credential.id).password, credential.password);

  const basicCredential = Vault.makeCredential({ site: 'example.com:8080', title: 'Native Basic', username: 'basic-user', password: 'basic-secret', authType: 'basic', autoBasicAuth: false });
  reread.credentials.push(basicCredential);
  await Vault.saveVault('a-long-test-master-password', reread);

  const mergeCurrent = [Vault.makeCredential({
    id: 'browser-wins', site: 'https://merge.example/login', title: 'Browser copy', username: ' Alice ', password: 'browser-password'
  })];
  const mergeIncoming = [
    { id: 'file-conflict', site: 'merge.example', title: 'File copy', username: 'alice', password: 'file-password' },
    { id: 'file-only-1', site: 'only-file.example:8080', title: 'File-only A', username: 'bob', password: 'file-only-password' },
    { id: 'file-only-2', site: 'https://second-file.example/path', title: 'File-only B', username: 'charlie', password: 'second-file-password' }
  ];
  const mergeResult = Vault.mergeCredentials(mergeCurrent, mergeIncoming);
  assert.equal(mergeResult.added, 2, 'file-only entries are added when importing into a browser vault');
  assert.equal(mergeResult.conflicts, 1, 'site + username conflicts are counted');
  assert.equal(mergeResult.credentials.find((item) => item.id === 'browser-wins').password, 'browser-password', 'browser credentials win conflicts');
  assert.equal(mergeResult.credentials.length, 3);
  const emptyMerge = Vault.mergeCredentials([], mergeIncoming);
  assert.equal(emptyMerge.added, 3, 'a freshly created empty browser vault imports all file credentials');
  assert.equal(emptyMerge.credentials.length, 3);

  const csv = Vault.exportCsv(reread.credentials);
  const parsed = Vault.parseCsv(csv);
  assert.equal(parsed.credentials.length, 3);
  assert.equal(parsed.errors.length, 0);
  const csvImportedCredential = parsed.credentials.find((item) => item.title === credential.title);
  assert.equal(csvImportedCredential.password, credential.password);
  assert.equal(csvImportedCredential.notes, credential.notes);
  assert.equal(parsed.credentials.find((item) => item.title === 'Native Basic').authType, 'basic', 'CSV export/import must preserve HTTP Basic Auth login type');
  assert.equal(parsed.credentials.find((item) => item.title === 'Native Basic').autoBasicAuth, false, 'CSV export/import preserves the single automatic Basic Auth option');
  const basicCsvWithoutHttpFlag = Vault.parseCsv('title,site,username,password,authType,autoBasicAuth\nOld lab,http://lab.example:8080,lab-user,lab-secret,basic,true');
  assert.equal(basicCsvWithoutHttpFlag.credentials[0].autoBasicAuth, true, 'CSV preserves the automatic Basic Auth option');
  assert.equal('allowInsecureHttpBasicAuth' in basicCredential, false, 'new credentials no longer expose an insecure-HTTP toggle');
  assert.equal(Vault.makeCredential({ site: 'example.com', password: 'x', autoBasicAuth: true }).autoBasicAuth, true, 'automatic Basic Auth is a single per-entry option');

  await Vault.changeMasterPassword('a-long-test-master-password', 'a1!b', reread);
  await assert.rejects(() => Vault.unlockVault('a-long-test-master-password'), /Unable to unlock/);
  assert.equal((await Vault.unlockVault('a1!b')).credentials.length, 3, 'four-character mixed master passwords are accepted');

  const otherVault = openVaultContext();
  const first = await Vault.unlockVault('a1!b');
  const second = await otherVault.unlockVault('a1!b');
  const firstEdit = Vault.makeCredential({ site: 'first.example', password: 'example' });
  const secondEdit = otherVault.makeCredential({ site: 'second.example', password: 'example' });
  const writes = await Promise.allSettled([
    Vault.saveVault('a1!b', first, [...first.credentials, firstEdit]),
    otherVault.saveVault('a1!b', second, [...second.credentials, secondEdit])
  ]);
  assert.equal(writes[0].status, 'fulfilled');
  assert.equal(writes[1].reason?.code, 'vault-changed');
  assert.equal(second.credentials.length, 3, 'a rejected save leaves the open snapshot unchanged');
  assert.equal((await otherVault.unlockVault('a1!b')).credentials.at(-1).site, 'first.example');

  assert.equal(Vault.generatePassword(24).length, 24);
  assert.equal(Vault.normalizeSite('https://EXAMPLE.com:8443/path'), 'example.com:8443');
  console.log('All Local Vault core tests passed.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
