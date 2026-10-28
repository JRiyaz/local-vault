const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const optionsCss = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');

// The picker should be mounted inside the active page dialog when one is detected,
// rather than centered at the document root and hidden underneath the dialog.
assert.match(source, /function findModalRootForField\(field\)/);
assert.match(source, /function findVisibleModalRoot\(\)/);
assert.match(source, /const modalRoot = findModalRootForField\(field\) \|\| \(preferModal \|\| !field \? findVisibleModalRoot\(\) : null\)/);
assert.match(source, /const nextMode = modalRoot \? 'container' : 'viewport'/);
assert.match(source, /nextRoot\.append\(host\)/);
assert.match(source, /ensureUi\(field \|\| activeField, !field\)/);
assert.match(source, /const fieldBottom = container \? rect\.bottom - containerRect\.top/);
assert.match(source, /host\.style\.setProperty\('z-index', '2147483647', 'important'\)/);
assert.match(source, /host\.style\.setProperty\('pointer-events', 'auto', 'important'\)/);
assert.match(source, /if \(host\?\.isConnected\) host\.remove\(\);\s*restoreModifiedRootPosition\(\);\s*uiMountRoot = null;/);

// Do not rely on the Popover API/top-layer ordering that failed to solve the reported modal case.
assert.doesNotMatch(source, /showPopover\(|hidePopover\(|popover-open|setAttribute\('popover'/);

// Keep scroll/resize re-positioning while avoiding forced re-mounts.
assert.match(source, /window\.addEventListener\('resize', \(\) => \{ if \(activeField\) placePanel\(activeField, false\); \}/);
assert.match(source, /window\.addEventListener\('scroll', \(\) => \{ if \(activeField\) placePanel\(activeField, false\); \}/);

// The page must allow users to unlock inline rather than redirecting them to an extension page.
assert.match(source, /function renderInlineUnlock\(/);
assert.match(source, /type: 'localVault:unlockFromPage'/);
assert.match(source, /Unlock & show logins/);
assert.match(source, /onUnlocked:\s*async\s*\(\)\s*=>\s*\{[\s\S]*?showTopFramePicker\(message\)/);
assert.doesNotMatch(source, /function askToUnlock\(field, candidate\)[\s\S]{0,650}localVault:openManager/,
  'the locked picker should not open the extension manager just to unlock');

// Checkbox inputs should not inherit the 100%-width text field rule that caused the Basic Auth label to drift away.
assert.match(optionsCss, /\.form-field input\[type=\"checkbox\"\][\s\S]*?width:\s*16px/);
assert.match(optionsCss, /\.checkbox-line\s*\{[\s\S]*?grid-template-columns:\s*16px minmax\(0, 1fr\)/);


const capturePromptStart = source.indexOf('function renderCapturePrompt(');
const capturePromptEnd = source.indexOf('function showTopFrameSavePrompt(', capturePromptStart);
assert.ok(capturePromptStart >= 0 && capturePromptEnd > capturePromptStart, 'inline capture prompt is present');
const capturePromptSource = source.slice(capturePromptStart, capturePromptEnd);
assert.match(capturePromptSource, /updatePendingCaptureFromPrompt/,
  'save/update prompt sends edited credentials to the background for validated commit');
assert.match(capturePromptSource, /renderInlineUnlock\(/,
  'save/update can request a master password inline when re-encryption is required');
assert.doesNotMatch(capturePromptSource, /localVault:openManager|openOptionsPage/,
  'page save/update must not navigate to the extension manager');

console.log('Local Vault dialog-aware picker and inline-unlock checks passed.');
