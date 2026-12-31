const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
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
assert.equal(manifest.version, '2.6.7', 'manifest version matches the package');

const ids = [...popupHtml.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
assert.equal(ids.length, new Set(ids).size, 'popup HTML does not contain duplicate IDs');

console.log('Popup UI regression checks passed.');

test('Enter in the toolbar password field uses the same guarded submission as the Unlock button', async () => {
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        dataset: {}, listeners: {}, classList: { toggle() {} },
        addEventListener(name, callback) { this.listeners[name] = callback; },
        replaceChildren() {}, append() {}
      });
    }
    return elements.get(id);
  }
  const sent = [];
  let finishUnlock;
  let attempts = 0;
  vm.runInNewContext(popupJs, {
    document: { getElementById, createElement: () => ({}), addEventListener() {} },
    VaultCore: {
      unlockVault(password) {
        assert.equal(password, 'test-master-password');
        attempts++;
        return new Promise((resolve) => { finishUnlock = () => resolve({ credentials: [] }); });
      }
    },
    chrome: { runtime: { async sendMessage(message) { sent.push(message.type); return { ok: true }; } } }
  });

  const input = getElementById('masterPassword');
  const form = getElementById('unlockForm');
  const button = getElementById('btnUnlock');
  let pending;
  form.requestSubmit = (submitter) => {
    assert.equal(submitter, button);
    pending = form.listeners.submit({ preventDefault() {} });
  };
  function keydown(options) {
    const event = {
      key: 'Enter', preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; },
      ...options
    };
    input.listeners.keydown(event);
    return event;
  }
  input.value = 'test-master-password';
  assert.equal(keydown({ isComposing: true }).prevented, undefined);
  assert.equal(keydown({ key: 'Escape' }).prevented, undefined);
  assert.equal(keydown({ repeat: true }).prevented, true);
  assert.equal(attempts, 0);
  const enter = keydown();
  assert.equal(enter.prevented, true);
  assert.equal(enter.stopped, true);
  assert.equal(button.disabled, true);
  keydown();
  assert.equal(attempts, 1);
  finishUnlock();
  await pending;
  assert.deepEqual(sent, ['localVault:setSession', 'localVault:touchSession']);
  assert.equal(input.value, '');
  assert.equal(button.disabled, false);
});
