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
assert.match(popup, /saveMasterPasswordWrap/, 'session-only popup offers an inline master-password field when saving');
assert.match(popup, /workingVault = await VaultCore\.unlockVault\(workingMasterPassword\)/, 'popup can decrypt the existing vault inline before saving/updating a credential');
assert.match(popup, /matches.length === 1/, 'popup updates a unique site-and-username match instead of creating a duplicate');
assert.match(popup, /type:\s*'localVault:getSessionCredentialForExtension'/, 'popup should request a single credential only after selection');
assert.match(popup, /Authenticate once & reload/, 'popup offers a one-time selected-credential Basic Auth retry');
assert.match(popup, /localVault:armOneShotBasicAuth/, 'popup arms the selected credential for one request instead of separate clipboard actions');
assert.doesNotMatch(popup, /sessionResumedNotice|Copy username|Copy password|browser-owned: use Copy/i, 'popup removes Basic Auth limitation notices and separate copy buttons');
assert.match(content, /message\?\.type\s*===\s*'localVault:sessionChanged'/,
  'content scripts must refresh the picker after the session changes');

console.log('Active-tab session notification regression checks passed.');
