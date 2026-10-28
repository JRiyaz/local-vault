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
assert.match(content, /message\?\.type\s*===\s*'localVault:sessionChanged'/,
  'content scripts must refresh the picker after the session changes');

console.log('Active-tab session notification regression checks passed.');
