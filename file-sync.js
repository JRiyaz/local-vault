(() => {
  'use strict';
  const DB_NAME = 'local-vault-file-sync';
  const STORE = 'handles';
  const HANDLE_KEY = 'vault-directory';
  const FILE_NAME = 'local-vault.encrypted.json';
  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open file-sync settings.'));
    });
  }
  async function withStore(mode, callback) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const store = tx.objectStore(STORE);
        let result;
        try { result = callback(store, resolve, reject); } catch (error) { reject(error); }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error || new Error('File-sync settings transaction failed.'));
        tx.onabort = () => reject(tx.error || new Error('File-sync settings transaction aborted.'));
      });
    } finally { db.close(); }
  }
  async function saveDirectoryHandle(handle) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(handle, HANDLE_KEY);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
    db.close();
  }
  async function getDirectoryHandle() {
    const db = await openDb();
    const handle = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(HANDLE_KEY);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
    db.close(); return handle;
  }
  async function clearDirectoryHandle() {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(HANDLE_KEY);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    db.close();
  }
  async function getPermission(handle, request = false) {
    const descriptor = { mode: 'readwrite' };
    let permission = await handle.queryPermission(descriptor);
    if (permission !== 'granted' && request && handle.requestPermission) permission = await handle.requestPermission(descriptor);
    if (permission !== 'granted') throw new Error('Folder access is not currently granted. Click Choose folder and select the folder again.');
  }
  async function getFileHandle(handle, create = false) { return handle.getFileHandle(FILE_NAME, { create }); }
  async function inspectExistingFile(handle, requestPermission = false) {
    await getPermission(handle, requestPermission);
    try {
      const fileHandle = await getFileHandle(handle, false);
      const file = await fileHandle.getFile();
      return { exists: true, size: file.size, lastModified: file.lastModified };
    } catch (error) {
      if (error?.name === 'NotFoundError') return { exists: false, size: 0, lastModified: 0 };
      throw error;
    }
  }
  async function readEnvelopeFromDirectory(handle, requestPermission = false) {
    await getPermission(handle, requestPermission);
    const fileHandle = await getFileHandle(handle, false);
    const file = await fileHandle.getFile();
    const parsed = JSON.parse(await file.text());
    if (!parsed || parsed.kind !== 'local-vault-encrypted-backup' || !parsed.envelope) throw new Error('The selected file is not a supported Local Vault encrypted file.');
    return parsed.envelope;
  }
  async function writeEnvelopeToDirectory(handle, envelope, requestPermission = false) {
    await getPermission(handle, requestPermission);
    const fileHandle = await getFileHandle(handle, true);
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(JSON.stringify({
        kind: 'local-vault-encrypted-backup', formatVersion: 1,
        updatedAt: new Date().toISOString(), envelope
      }, null, 2));
      await writable.close();
    } catch (error) { try { await writable.abort(); } catch {} throw error; }
  }
  async function writeLatestEnvelope() {
    const handle = await getDirectoryHandle();
    if (!handle) return { ok: false, reason: 'not-configured' };
    const stored = await chrome.storage.local.get('localVaultEncrypted');
    if (!stored.localVaultEncrypted) return { ok: false, reason: 'no-vault' };
    await writeEnvelopeToDirectory(handle, stored.localVaultEncrypted, false);
    return { ok: true };
  }
  const api = { FILE_NAME, saveDirectoryHandle, getDirectoryHandle, clearDirectoryHandle, inspectExistingFile, readEnvelopeFromDirectory, writeEnvelopeToDirectory, writeLatestEnvelope };
  if (typeof window !== 'undefined') window.LocalVaultFileSync = api;
  if (typeof globalThis !== 'undefined') globalThis.LocalVaultFileSync = api;
})();
