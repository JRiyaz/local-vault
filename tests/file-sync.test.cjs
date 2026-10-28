const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const context = { console, Date, JSON, Promise, Error, Object, Number, String };
vm.createContext(context);
vm.runInContext(fs.readFileSync(require.resolve('../file-sync.js'), 'utf8'), context);
const FileSync = context.LocalVaultFileSync;
assert.ok(FileSync, 'file-sync API is exported for the extension page and offscreen document');

function dirHandle({ fileExists, envelope = null } = {}) {
  const state = { content: '', wrote: false };
  const file = {
    async getFile() {
      return { size: state.content.length, lastModified: 123, async text() { return state.content; } };
    },
    async createWritable() {
      return {
        async write(text) { state.content = String(text); state.wrote = true; },
        async close() {},
        async abort() {}
      };
    }
  };
  return {
    state,
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async getFileHandle(name, options = {}) {
      assert.equal(name, FileSync.FILE_NAME);
      if (fileExists) return file;
      if (options.create) return file;
      const error = new Error('No such file'); error.name = 'NotFoundError'; throw error;
    }
  };
}

(async () => {
  const existing = dirHandle({ fileExists: true });
  const status = await FileSync.inspectExistingFile(existing, true);
  assert.equal(status.exists, true, 'existing backup is detected instead of being blindly overwritten');

  const missing = dirHandle({ fileExists: false });
  const missingStatus = await FileSync.inspectExistingFile(missing, true);
  assert.equal(missingStatus.exists, false, 'a missing file is distinguished from an access error');

  const target = dirHandle({ fileExists: false });
  const envelope = { formatVersion: 1, kdf: 'PBKDF2-SHA-256', cipher: 'AES-256-GCM', salt: 'safe-salt', iv: 'safe-iv', ciphertext: 'encrypted-payload' };
  await FileSync.writeEnvelopeToDirectory(target, envelope, true);
  assert.equal(target.state.wrote, true, 'explicit file update writes an envelope');
  const stored = JSON.parse(target.state.content);
  assert.equal(stored.kind, 'local-vault-encrypted-backup');
  assert.deepEqual(stored.envelope, envelope);
  assert.equal(target.state.content.includes('masterPassword'), false, 'file does not contain a master-password field');
  assert.equal(target.state.content.includes('plaintext-password'), false, 'file writes the encrypted envelope, not plaintext credentials');

  const optionsSource = fs.readFileSync(require.resolve('../options.js'), 'utf8');
  const chooseStart = optionsSource.indexOf('async function chooseVaultFolder()');
  const chooseEnd = optionsSource.indexOf('async function clearVaultFolder()', chooseStart);
  const chooseBody = optionsSource.slice(chooseStart, chooseEnd);
  assert.ok(chooseBody.indexOf('inspectExistingFile') >= 0, 'folder selection checks whether the backup already exists');
  assert.ok(chooseBody.indexOf('if (fileStatus.exists)') < chooseBody.indexOf('writeEnvelopeToDirectory'), 'existing backup is preserved before any write path');
  assert.match(chooseBody, /localVaultFileSyncReady:\s*false/, 'choosing an existing file suspends automatic write until import or explicit update');

  const reloadStart = optionsSource.indexOf('async function reloadVaultFile()');
  const reloadEnd = optionsSource.indexOf("$('setupForm')", reloadStart);
  const reloadBody = optionsSource.slice(reloadStart, reloadEnd);
  assert.match(reloadBody, /VaultCore\.mergeCredentials/, 'reload uses tested merge logic instead of a duplicate ad-hoc implementation');
  assert.match(reloadBody, /incomingCount/, 'reload reports the number of entries found in the file');

  const backgroundSource = fs.readFileSync(require.resolve('../background.js'), 'utf8');
  assert.match(backgroundSource, /if \(!changes\.localVaultEncrypted\.oldValue\) return/, 'a newly created vault cannot auto-overwrite an existing backup');
  assert.match(backgroundSource, /localVaultFileSyncReady\s*!==\s*true/, 'automatic file writes wait until a backup baseline is established');
  console.log('Local Vault encrypted-file sync regression checks passed.');
})().catch((error) => { console.error(error); process.exitCode = 1; });
