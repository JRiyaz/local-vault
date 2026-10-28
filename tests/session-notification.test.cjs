const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
const content = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

assert.match(popup, /chrome\.tabs\.sendMessage\(activeTab\.id,\s*\{\s*type:\s*'localVault:sessionChanged'\s*\}\)/,
  'unlock/lock must notify content scripts via tabs.sendMessage');
assert.doesNotMatch(popup, /chrome\.runtime\.sendMessage\(\{\s*type:\s*'localVault:sessionChanged'/,
  'runtime.sendMessage cannot deliver this notification to the webpage content scripts');
assert.match(popup, /if\s*\(!published\?\.ok\)/,
  'the popup must reject a failed background session publish');
assert.match(popup, /type:\s*'localVault:touchSession'/,
  'the popup must verify that the session was activated');
assert.match(popup, /type:\s*'localVault:getSessionStatus'/, 'popup should resume the temporary session when reopened');
assert.doesNotMatch(popup, /saveMasterPasswordWrap|workingVault = await VaultCore\.unlockVault/, 'toolbar popup does not retain the removed save/edit form');
assert.match(popup, /type:\s*'localVault:getSessionCredentialForExtension'/, 'popup should request a single credential only after selection');
assert.match(popup, /Fill & reload/, 'popup offers a one-time selected-credential Basic Auth retry');
assert.match(popup, /Fill credentials/, 'popup offers ordinary HTML-form autofill');
assert.match(popup, /credential-actions-row/, 'the fill actions share one horizontal row');
assert.match(popup, /btnSaveFromPage/, 'popup restores the Save from page action');
assert.match(popup, /btnAddLogin/, 'popup restores the Add login action');
assert.match(popup, /credential-edit-button/, 'each matching credential exposes an Edit action');
assert.match(popup, /popupCredentialForm/, 'the add/edit form stays inside the toolbar popup');
assert.match(popup, /saveCredentialFromPopup/, 'popup commits add/edit through the trusted background');
assert.match(popup, /localVault:armOneShotBasicAuth/, 'popup arms the selected credential for one request instead of separate clipboard actions');
assert.doesNotMatch(popup, /sessionResumedNotice|Copy username|Copy password|browser-owned: use Copy/i, 'popup keeps Basic Auth flow free from limitation banners and separate copy buttons');
assert.match(content, /message\?\.type\s*===\s*'localVault:sessionChanged'/,
  'content scripts must refresh the picker after the session changes');

console.log('Active-tab session notification regression checks passed.');
