const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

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

console.log('Local Vault dialog-aware picker mounting checks passed.');
