# Changelog

## 2.6.7
- The in-page picker ignores search boxes and unrelated contact fields. It opens below, beside, or above a login field without moving keyboard focus away.
- Pressing Enter in the toolbar password field now uses the same unlock flow as clicking **Unlock vault**.
- Vault saves reject stale edits instead of overwriting newer changes. Normal saves reuse the verified encryption key.
- Lock is no longer undone by an in-flight session activity update. Activity updates write only a timestamp and are throttled.
- Embedded autofill acknowledges successful fills without opening a second picker in the child frame.
- Extended the unlocked session's inactivity timeout to 12 hours.

## Planned
- [ ] Per-site autofill controls: disable the in-page picker on selected sites while keeping toolbar autofill available.

## 2.6.6
- Fixed encrypted-file reload/restore for a freshly installed or empty browser vault by moving credential merging into a tested core helper. File-only credentials are now imported even when the browser vault starts empty; site + username conflicts retain the browser copy.
- Fixed a data-loss hazard: choosing a folder that already contains `local-vault.encrypted.json` no longer overwrites the backup with the current browser vault. Existing backups are preserved until **Reload passwords** succeeds or the user explicitly selects **Update file**.
- Added a file-sync readiness gate so automatic writes stay disabled until the file has been imported successfully or explicitly updated; sync is paused before switching a selected folder. Newly created browser vaults cannot auto-overwrite an existing backup.
- Improved reload status to report the number of file entries, additions, conflicts, and resulting browser total; a valid empty backup is reported explicitly.
- Added regression tests for empty-browser restore, conflict precedence, existing-file preservation, and encrypted-envelope-only writes.

## 2.6.4
- Restored compact **Save from page** and **Add login** actions in the toolbar popup.
- Added an **Edit** button to each credential matching the active site.
- Added an in-popup credential editor that pre-populates existing values and writes changes back to the encrypted vault.
- Added page-form capture from the current tab, including eligible embedded frames, for one-click prefill of the add/update form.
- Master password is requested inline only when the user confirms a save; the popup never stores it beyond the current operation.

# Changelog

## 2.6.3

- Reduced the master-password minimum to 4 characters; any characters are accepted, with no letters-only restriction.
- Removed the toolbar popup's **Save from page** and **Add login** buttons; use the page's inline save/update prompt or the manager for adding entries.
- Placed **Fill credentials** and **Fill & reload** side by side for each saved login.
- Improved the fill error message for browser-native HTTP Basic Auth challenges: HTML form autofill works on ordinary HTTP/HTTPS pages, while native Basic Auth uses the one-shot authentication path rather than DOM field injection.
- Removed retention of the master password and full decrypted vault from the popup after unlocking; the popup now keeps only credential metadata and requests the selected credential from the background when needed.
- Added regression checks for 4-character mixed master passwords and the simplified popup actions.

## 2.6.2

- Removed repeated Basic Auth limitation banners and separate username/password copy actions from the toolbar popup.
- Removed the per-entry unencrypted-HTTP toggle; **Automatically answer Basic Auth prompts** is now the sole persistent Basic Auth option and applies to exact host:port matches on HTTP or HTTPS.
- Added **Authenticate once & reload**, which arms a short-lived, tab-and-host-bound Basic Auth response for the account the user selected even if persistent automatic answering is off.
- Added inline toolbar popup save/update for Basic Auth endpoints. When the popup only has a session view, it asks for the master password in the popup itself, decrypts the existing vault, updates a unique site+username match or adds a new entry, then re-encrypts the vault.
- Lowered the master-password minimum from 10 to 7 characters for vault creation and password changes.
- Moved **Generate strong password** onto the password-label row in the vault manager form.
- Updated CSV shape/tests to remove the unencrypted-HTTP checkbox field while retaining compatibility with old imports.

## 2.6.1

- Replaced extension-manager navigation from page save/update prompts with a Chrome-style in-page form containing editable username and password fields.
- Existing site + username entries are classified as updates; new identities are saved as new entries, and duplicate ambiguous matches require explicit confirmation.
- When a master password is needed to re-encrypt the vault, the prompt remains inline; no save/update action opens the manager page.
- Removed the conceptual dependency on a separate website-vs-Basic-Auth login type. All saved credentials can fill website forms; Basic Auth automatic answering is an independent per-credential opt-in.
- Documented the Chromium API limitation: extensions cannot prefill fields in the browser-owned HTTP Basic Auth dialog. The popup provides a one-shot Fill & reload action when automatic answering is disabled; automatic answering bypasses the dialog and is never enabled implicitly.
- Updated regression coverage for inline save/update, encrypted commit, type-independent matching, and native Basic Auth dialog guidance.


## 2.5.3

- Added inline master-password unlock to the in-page picker. A successful unlock immediately loads matching credential labels without opening the extension manager.
- Reused the existing vault decryption implementation in the extension service worker. The content script sends the master password to the background and receives only success/failure; decrypted credentials remain in trusted extension session storage.
- Embedded-frame inline unlock requires the existing short-lived tab/frame/site route token.
- Fixed the Basic Auth HTTP checkbox layout so its label and warning remain readable at narrow widths.
- New Basic Auth entries default to allowing HTTP, with a prominent cleartext warning. Existing records retain their stored setting to avoid silently changing their security posture.
- Added regression tests for correct/incorrect in-page unlock, site mismatch, embedded-frame routed unlock, Basic Auth defaults, and CSV defaults.

## 2.5.2

- Fixed Basic Auth over HTTP for trusted endpoints through an explicit per-entry unsafe-HTTP opt-in; defaults remain secure (disabled).
- Added popup session resume so closing the toolbar popup does not look like the vault was locked when the background session is still active.
- Popup now displays matching Basic Auth entries, explains when HTTP is blocked or multiple records are ambiguous, and can reload the page to retry a Basic Auth challenge after unlocking.
- CSV export/import preserves the per-entry insecure HTTP choice (imports default to disabled unless explicitly true).

## 2.5.1

- Fixed session-change notifications to reach content scripts through the active tab.
- The popup now verifies the background session is active before showing the vault as unlocked.
- Replaced the generic inline “unavailable” message with actionable diagnostics and a Retry button.
- Hardened site-match filtering against malformed stored records.

## 2.5.0

- Replaced the fragile Popover API stacking strategy with dialog-aware mounting. The in-page picker now mounts inside the closest visible dialog/modal containing the login field, so it participates in the same stacking context as the form instead of appearing behind it.
- When a login field is inside an iframe and the picker is rendered in the top document, the picker finds the top document's visible dialog and mounts there; otherwise it falls back to a viewport-level inline overlay.
- Positions the picker relative to the field or dialog, clamps it to the available dialog/viewport area, and explicitly enables pointer events so website modal styles such as `body { pointer-events: none; }` are less likely to make the picker unclickable. The dialog positioning adjustment is restored when the picker closes.
- Adds regression checks for dialog-aware mounting and removes string tests that only verified Popover API calls rather than the visibility strategy.

## 2.4.0

- Fixed picker layering for embedded/cross-origin login frames: the main/top-level document renders the UI in its own Popover API top layer, avoiding the iframe stacking boundary.
- Added short-lived, tab/frame/site-bound routing tokens in extension session storage. The main frame receives metadata only; after a deliberate click, the background forwards the selected credential directly to the originating frame.
- Routed embedded signup/manual-save prompts to the top-level page too, without sending the candidate password through the parent page.
- Added background tests for iframe routing, tab isolation, direct-to-frame filling, and embedded signup save prompts.

## 2.3.0

- Promotes the in-page credential picker to the browser top layer using the Popover API, so website-owned modal sign-in dialogs do not cover it due to ordinary z-index stacking.
- Changed match discovery to return only credential metadata. The background releases a single credential password to the isolated content script only after the user selects that credential, with exact-host-and-port checks.
- Kept signup capture deduplication in the background without returning existing stored passwords during page-side discovery.
- Raised the minimum Chromium version to 114 for Popover API support.
- Requires explicit extra confirmation before filling a password over unencrypted HTTP.

## 2.2.0

- Improved detection for username, email, mobile/telephone, and password inputs.
- Supports content-script injection in matching frames for more embedded login forms.
- Added in-page save/update action once a password is entered and a temporary post-submit save suggestion with explicit confirmation.
- Adds a login type selector for ordinary website forms versus HTTP Basic Auth.
- Added Chromium Manifest V3 `webRequestAuthProvider` handling for explicitly marked, uniquely matching Basic Auth credentials; automatically supplies them only over HTTPS.
- Prevents repeating the same Basic Auth credentials in a challenge loop, and does not guess if several matching Basic Auth records exist.
- Extended CSV import/export to preserve the credential login type.
- Expanded background tests for site isolation, temporary capture handling, Basic Auth matching, and HTTP safety.


## 2.6.5
- Added optional encrypted file mirror in a user-selected folder.
- Added Reload passwords (merge file-only entries; existing browser entries win conflicts) and Update file actions.
- Automatically mirrors encrypted vault-envelope changes to the selected file when filesystem permission remains granted.
- Master password is never stored in the file or file-sync settings.
