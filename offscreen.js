(() => {
  'use strict';
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'localVault:writeEncryptedFile') return false;
    LocalVaultFileSync.writeLatestEnvelope().then(sendResponse).catch((error) => sendResponse({ ok: false, reason: error.message || 'write-failed' }));
    return true;
  });
})();
