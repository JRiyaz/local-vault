const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const store = { 'old-intranet.local:8000': { username: 'legacy-user', password: 'legacy-secret' } };
global.crypto = webcrypto;
global.window = {};
global.chrome = {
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

vm.runInThisContext(fs.readFileSync(require.resolve('../vault-core.js'), 'utf8'));
const Vault = window.VaultCore;

(async () => {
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
  await Vault.saveVault('a-long-test-master-password', payload);
  const reread = await Vault.unlockVault('a-long-test-master-password');
  assert.equal(reread.credentials.length, 2);
  assert.equal(reread.credentials.find((item) => item.id === credential.id).password, credential.password);

  const basicCredential = Vault.makeCredential({ site: 'example.com:8080', title: 'Native Basic', username: 'basic-user', password: 'basic-secret', authType: 'basic', allowInsecureHttpBasicAuth: true });
  reread.credentials.push(basicCredential);
  await Vault.saveVault('a-long-test-master-password', reread);

  const csv = Vault.exportCsv(reread.credentials);
  const parsed = Vault.parseCsv(csv);
  assert.equal(parsed.credentials.length, 3);
  assert.equal(parsed.errors.length, 0);
  const csvImportedCredential = parsed.credentials.find((item) => item.title === credential.title);
  assert.equal(csvImportedCredential.password, credential.password);
  assert.equal(csvImportedCredential.notes, credential.notes);
  assert.equal(parsed.credentials.find((item) => item.title === 'Native Basic').authType, 'basic', 'CSV export/import must preserve HTTP Basic Auth login type');
  assert.equal(parsed.credentials.find((item) => item.title === 'Native Basic').allowInsecureHttpBasicAuth, true, 'CSV export/import must preserve explicit insecure-HTTP opt-in');
  const basicCsvWithoutHttpFlag = Vault.parseCsv('title,site,username,password,authType\nOld lab,http://lab.example:8080,lab-user,lab-secret,basic');
  assert.equal(basicCsvWithoutHttpFlag.credentials[0].allowInsecureHttpBasicAuth, true, 'Basic Auth CSV rows without an HTTP flag use the new Basic Auth default');
  const basicCsvExplicitlyDisabled = Vault.parseCsv('title,site,username,password,authType,allowInsecureHttpBasicAuth\nSafe lab,lab.example:8080,lab-user,lab-secret,basic,false');
  assert.equal(basicCsvExplicitlyDisabled.credentials[0].allowInsecureHttpBasicAuth, false, 'CSV may explicitly keep HTTP Basic Auth disabled');
  assert.equal(Vault.makeCredential({ site: 'example.com', password: 'x' }).allowInsecureHttpBasicAuth, true, 'new credentials default to the requested HTTP setting regardless of legacy login type');
  assert.equal(Vault.makeCredential({ site: 'example.com', password: 'x', authType: 'basic' }).allowInsecureHttpBasicAuth, true, 'new Basic Auth entries default to HTTP enabled as requested');
  assert.equal(Vault.makeCredential({ site: 'example.com', password: 'x', authType: 'basic', allowInsecureHttpBasicAuth: false }).allowInsecureHttpBasicAuth, false, 'an explicit user opt-out is respected');

  await Vault.changeMasterPassword('a-long-test-master-password', 'another-strong-master-password', reread);
  await assert.rejects(() => Vault.unlockVault('a-long-test-master-password'), /Unable to unlock/);
  assert.equal((await Vault.unlockVault('another-strong-master-password')).credentials.length, 3);
  assert.equal(Vault.generatePassword(24).length, 24);
  assert.equal(Vault.normalizeSite('https://EXAMPLE.com:8443/path'), 'example.com:8443');
  console.log('All Local Vault core tests passed.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
