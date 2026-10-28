const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const popupHtml = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
const popupJs = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
const popupCss = fs.readFileSync(path.join(root, 'popup.css'), 'utf8');
const optionsHtml = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
const coreJs = fs.readFileSync(path.join(root, 'vault-core.js'), 'utf8');

assert.doesNotMatch(popupHtml, /Save from page|Add login/, 'toolbar popup removes manual save/add buttons');
assert.match(popupJs, /textContent = 'Fill credentials'/, 'credential card uses the Fill credentials label');
assert.match(popupJs, /textContent = 'Fill & reload'/, 'credential card uses the Fill & reload label');
assert.match(popupJs, /actions\.append\(fill\)[\s\S]*actions\.append\(retry\)[\s\S]*item\.append\(actions\)/,
  'both actions are rendered in one action-row container');
assert.match(popupCss, /\.credential-actions-row\s*\{[^}]*display\s*:\s*grid[^}]*gap\s*:\s*8px/s,
  'action row uses a gap between side-by-side buttons');
assert.match(coreJs, /password\.length < 4/, 'master-password minimum is four characters');
assert.match(coreJs, /at least 4 characters/i, 'core validation explains the four-character minimum');
assert.match(optionsHtml, /minlength="4"/g, 'creation and change forms accept four-character passwords');
assert.doesNotMatch(optionsHtml, /minlength="7"|letters only|letters-only/i, 'no seven-character or letters-only UI restriction remains');
assert.match(popupJs, /If Chrome is showing a native Basic Auth dialog, use “Fill & reload”/,
  'native Basic Auth receives an actionable message instead of a generic unsupported-page error');

console.log('Popup UI regression checks passed.');
