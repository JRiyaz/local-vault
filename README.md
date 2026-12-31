# Local Vault 2.6.2

Local Vault is an offline-first Chromium browser extension for password storage and autofill. It stores an encrypted vault in the browser profile, keeps separate records for multiple accounts at the same hostname/IP:port, and offers an in-page credential picker so the toolbar icon does not need to be visible.

## Install (Chrome, Edge, Brave)

1. Extract this ZIP to a permanent folder.
2. Open `chrome://extensions` (Chrome), `edge://extensions` (Edge), or `brave://extensions` (Brave).
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select the extracted `local-vault` folder that contains `manifest.json`.
5. If upgrading an earlier unpacked version, load/reload the new folder and accept the updated permissions. Keep the extension in the same browser profile to retain its encrypted vault.
6. Open Local Vault once, create/unlock the vault, and add/import your logins.

To unlock from the toolbar popup, enter your master password and press **Enter** or click **Unlock vault**.

If another Local Vault window saves a change while the vault manager is open, the manager rejects saves based on its older copy. Reopen or reload the manager, unlock it, and retry the edit.

Version 2.5.0 replaces the previous Popover API approach after it failed to display reliably over the reported login dialog. The picker is mounted inside the closest detected HTML dialog/modal containing its anchor, or at the viewport level when there is no dialog.

The picker UI, including the inline master-password unlock form, is kept in a closed shadow root. The extension background verifies the master password and remains responsible for credential lookup and per-entry password release. For embedded frames, the top-level document receives account labels only; after a deliberate selection, the background relays the selected credential directly to the originating frame. HTTP Basic Auth support adds the `webRequest` and `webRequestAuthProvider` permissions plus HTTP/HTTPS host access. Review these permissions before enabling the extension.

## Hide the toolbar icon and use autofill

- The in-page picker works from the content script. You can hide or unpin the toolbar icon; the popup does not have to remain open.
- Focus a detected login field. The picker lists credentials for the exact hostname and port of the frame containing that field.
- The picker opens below the field when there is room, or beside or above it when space is tight. It leaves keyboard focus in the page field. For embedded logins, it opens next to the frame when there is room, or next to the field inside the frame otherwise.
- Select a saved entry to fill available fields. The extension does not submit a website form.
- For multi-step sign-in, select the saved entry on the username step and select it again on the password step.
- The picker ignores search boxes. Password fields and explicitly marked username fields are detected directly; generic email, phone, and account fields need sign-in context, such as a password field in the same form or a sign-in button. Sites with unusual custom widgets may need manual use through the manager.

## Save or update a login from a website

- When Local Vault detects a username/password pair, it shows an editable, browser-style prompt in the page with **Username** and **Password** fields. Nothing is saved until you confirm.
- If the vault is already unlocked, Local Vault checks the exact site + username. A unique existing entry offers **Update password?**; a new identity offers **Save password?**. If the same credentials are already saved, it reports that no update is needed. If multiple entries share the same site + username, it does not overwrite one silently and asks you to save a separate login.
- If the vault is locked, the prompt still stays on the page. Confirming Save/Update opens an inline master-password field, then classifies the credential against the decrypted vault and commits it. It does not navigate to the options/manager page. The master password is sent to the extension background for verification and is not returned to the website.
- On form submission, Local Vault may show a temporary save/update suggestion. Its candidate expires after five minutes. Review the editable values and explicitly confirm Save or Update.
- When a login form is embedded in an iframe, the top-level document displays the picker/save prompt; a short-lived route ties the operation to the original tab, frame, and site.

## HTTP Basic Authentication

HTTP Basic Auth uses a browser-owned challenge rather than a website form. Local Vault supports one per-entry **Automatically answer Basic Auth prompts** option. When it is enabled, the extension responds to the exact host-and-port challenge while the vault is unlocked. If it is disabled, the toolbar popup offers **Fill & reload**: after you select an account, Local Vault uses it for one challenge on that tab without changing the saved automatic setting. The one-shot token expires quickly, is bound to the selected tab and host:port, and is consumed on the first matching challenge. To add a new Basic Auth credential, use **Manage passwords**; the browser's native dialog does not expose the values you type to extensions, so the dialog itself cannot trigger a browser-style save prompt.

The in-page save/update prompt keeps the full action in the page: users can edit username and password, confirm Update or Save, and enter their master password inline when re-encryption is required. The toolbar popup no longer includes Save from page or Add login actions; use the in-page save/update prompt for website forms or **Manage passwords** to add Basic Auth credentials.

In the Basic Auth editor, **Automatically answer Basic Auth prompts** is the only authentication preference. It controls future matching challenges. When it is off, **Fill & reload** uses the selected credential for a single challenge without changing that preference. Because the separate HTTP transport checkbox has been removed, enabling automatic answering also permits matching credentials to be sent over plain HTTP; use it only for trusted endpoints on networks you control.

The master-password minimum is four characters for vault creation or a master-password change. Any characters are accepted; there is no letters-only restriction. Four-character passwords are substantially easier to guess, so use this minimum only if you accept the reduced security. Existing vaults keep working with their existing master password; this minimum applies only when creating or changing the master password.

## Security and limitations

- Persistent vault data is encrypted with AES-256-GCM. Its key is derived with PBKDF2-SHA-256.
- Embedded-frame picker routes are short-lived, stored in `chrome.storage.session`, and bound to the originating tab, frame, and exact hostname/port. The top-level document does not receive the selected password; the extension background sends it directly to the origin frame only after the user selects a login.
- The encrypted vault is held in extension `chrome.storage.local`, not a website's `localStorage` or its ordinary site data. The unlocked credential session is held in `chrome.storage.session`, limited to trusted extension contexts. The background returns only site-matching login metadata when the picker opens; the password for one credential is returned only after that entry is selected, and only to the isolated content script running on that exact hostname and port.
- The unlocked session expires after about 12 hours without relevant activity (including in incognito windows and in-place edits), after manual lock, or when the browser session ends. The manager page itself locks after one hour of inactivity.
- Save suggestions are temporarily held in session storage and expire after five minutes. They are not persisted to the encrypted vault until the user confirms saving.
- Passwords are necessarily exposed to a page when the user chooses to fill them there. A malicious or compromised site at the exact saved hostname can read a password after it is filled; only fill credentials on sites you trust. Use this extension only on a trusted device and trusted websites. On plain HTTP, the page/network can read a filled value. Basic Auth automatic answering over HTTP is controlled by the same per-entry toggle and has no additional HTTP checkbox.
- The in-page picker is mounted within detected HTML dialog/modal containers and is positioned relative to the focused field or dialog. Any temporary positioning change is restored when the picker closes. Site-specific markup can still limit placement, especially if a page uses unusual clipping/stacking rules. It cannot overlay browser-owned UI such as the native HTTP Basic Auth challenge dialog. The extension cannot run on browser-internal pages, and browser/site security restrictions can prevent access to some embedded or custom login forms. No password manager can reliably autofill every custom-built website widget.
- There is no master-password recovery. Keep it safe.
- CSV files contain unencrypted passwords; protect and delete exports when finished.
- Exact matching is by hostname and port, e.g. `example.com` differs from `example.com:8443`.
- No network requests or third-party libraries are used.

## Tests

Run the core, background, in-page unlock integration, and UI regression tests with Node.js:

```sh
node tests/core.test.cjs
node tests/background.test.cjs
node tests/inline-unlock.integration.test.cjs
node tests/picker-modal-mount.test.cjs
node tests/session-notification.test.cjs
```



## Toolbar popup quick actions (2.6.4)

The toolbar popup includes compact **Save from page** and **Add login** buttons. Each saved login for the active hostname and port has an **Edit** button. Add/edit stays inside the popup; after you submit the form, Local Vault asks for the master password inline to decrypt and re-encrypt the vault. The master password is not persisted by this flow.

**Save from page** reads filled HTML password fields from eligible frames in the active tab after an explicit user click. It cannot read a browser-owned HTTP Basic Auth dialog; use **Add login** to create Basic Auth credentials manually.


## Optional encrypted local-file mirror (2.6.6)

Open Manage Vault → Encrypted file sync → Choose folder. Chromium asks you to choose the folder; extensions cannot safely accept an arbitrary typed Windows/Linux path and access it without the browser's permission picker. Local Vault creates `local-vault.encrypted.json` in that folder. The file contains the existing AES-GCM encrypted vault envelope only; the master password is never stored in the file.

When you choose a folder, Local Vault first checks whether `local-vault.encrypted.json` already exists. If it exists, the file is preserved: click **Reload passwords** to merge file-only entries into the browser vault, or explicitly click **Update file** to replace the file with the current browser vault. Merely selecting a folder never overwrites an existing backup. After a successful reload or explicit update, future vault changes automatically mirror the encrypted envelope. Existing browser entries win conflicts (site + username); entries found only in the file are added. Reload reports the file entry count, entries added, conflicts retained from the browser, and resulting browser total. If permission expires, choose the folder again. Keep the file private and make separate backups if needed.
