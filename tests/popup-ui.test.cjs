const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const popupHtml = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
const popupJs = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
const popupCss = fs.readFileSync(path.join(root, 'popup.css'), 'utf8');
const optionsHtml = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
const coreJs = fs.readFileSync(path.join(root, 'vault-core.js'), 'utf8');
const backgroundJs = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

assert.match(popupHtml, /id="btnSaveFromPage"[^>]*>Save from page</, 'compact Save from page action is restored');
assert.match(popupHtml, /id="btnAddLogin"[^>]*>\+ Add login</, 'compact Add login action is restored');
assert.match(popupHtml, /id="credentialEditorState"/, 'add/edit editor stays inside the toolbar popup');
assert.match(popupHtml, /id="popupCredentialForm"/, 'popup includes an editable credential form');
assert.match(popupHtml, /id="popupMasterConfirmBlock"[^>]*class="[^"]*hidden/, 'master password prompt is initially hidden and can appear inline');
assert.match(popupJs, /textContent = 'Fill credentials'/, 'credential card uses the Fill credentials label');
assert.match(popupJs, /textContent = 'Fill & reload'/, 'credential card uses the Fill & reload label');
assert.match(popupJs, /credential-edit-button/, 'each credential has an Edit control');
assert.match(popupJs, /localVault:saveCredentialFromPopup/, 'popup save/edit commits through the trusted background');
assert.match(popupJs, /target: \{ tabId: activeTab\.id, allFrames: true \}/, 'Save from page can read eligible form fields from embedded frames');
assert.match(popupJs, /getSessionCredentialForExtension/, 'editing retrieves the selected credential into the trusted popup only');
assert.match(popupCss, /\.popup-quick-actions\s*\{[^}]*display\s*:\s*flex/s, 'the add/save controls use a compact row');
assert.match(popupCss, /\.credential-edit-button/, 'the Edit control has dedicated styling');
assert.match(backgroundJs, /localVault:saveCredentialFromPopup/, 'background implements encrypted add/edit for the popup');
assert.match(backgroundJs, /if \(!isExtensionPage\(sender\)\) return \{ ok: false, reason: 'not-authorized' \}/, 'popup save is restricted to extension pages');
assert.match(coreJs, /password\.length < 4/, 'master-password minimum is four characters');
assert.match(coreJs, /at least 4 characters/i, 'core validation explains the four-character minimum');
assert.match(optionsHtml, /minlength="4"/g, 'creation and change forms accept four-character passwords');
assert.doesNotMatch(optionsHtml, /minlength="7"|letters only|letters-only/i, 'no seven-character or letters-only UI restriction remains');
assert.equal(manifest.version, '2.6.6', 'manifest version matches the package');

const ids = [...popupHtml.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
assert.equal(ids.length, new Set(ids).size, 'popup HTML does not contain duplicate IDs');

console.log('Popup UI regression checks passed.');
