# Local Vault 2.6.1

Local Vault is an offline-first Chromium browser extension for password storage and autofill. It stores an encrypted vault in the browser profile, keeps separate records for multiple accounts at the same hostname/IP:port, and offers an in-page credential picker so the toolbar icon does not need to be visible.

## Install (Chrome, Edge, Brave)

1. Extract this ZIP to a permanent folder.
2. Open `chrome://extensions` (Chrome), `edge://extensions` (Edge), or `brave://extensions` (Brave).
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select the extracted `local-vault` folder that contains `manifest.json`.
5. If upgrading an earlier unpacked version, load/reload the new folder and accept the updated permissions. Keep the extension in the same browser profile to retain its encrypted vault.
6. Open Local Vault once, create/unlock the vault, and add/import your logins.

Version 2.5.0 replaces the previous Popover API approach after it failed to display reliably over the reported login dialog. The picker is now mounted inside the closest visible HTML dialog/modal containing the focused login field and positioned relative to that container. When a form is in an embedded frame and the top document renders the picker, Local Vault searches the top document for its visible dialog and mounts inside it; when no dialog is found, it uses a viewport-level overlay. This matches the field-adjacent, page-injected approach used by established password managers more closely than a centered extension popup.

The picker UI, including the inline master-password unlock form, is kept in a closed shadow root. The extension background verifies the master password and remains responsible for credential lookup and per-entry password release. For embedded frames, the top-level document receives account labels only; after a deliberate selection, the background relays the selected credential directly to the originating frame. HTTP Basic Auth support adds the `webRequest` and `webRequestAuthProvider` permissions plus HTTP/HTTPS host access. Review these permissions before enabling the extension.

## Hide the toolbar icon and use autofill

- The in-page picker works from the content script. You can hide or unpin the toolbar icon; the popup does not have to remain open.
- Focus a username, email, mobile/phone, or password field. The picker lists credentials for the exact hostname and port of the frame containing that field, and is rendered in the main page even when the field is inside an embedded login iframe.
- Select a saved entry to fill available fields. The extension does not submit a website form.
- For multi-step sign-in, select the saved entry on the username step and select it again on the password step.
- Common field types (`username`, email, telephone/mobile, text fields with matching labels/IDs/placeholders, and password fields) are detected. Sites with unusual custom widgets may need manual use through the manager.

## Save or update a login from a website

- When Local Vault detects a username/password pair, it shows an editable, browser-style prompt in the page with **Username** and **Password** fields. Nothing is saved until you confirm.
- If the vault is already unlocked, Local Vault checks the exact site + username. A unique existing entry offers **Update password?**; a new identity offers **Save password?**. If the same credentials are already saved, it reports that no update is needed. If multiple entries share the same site + username, it does not overwrite one silently and asks you to save a separate login.
- If the vault is locked, the prompt still stays on the page. Confirming Save/Update opens an inline master-password field, then classifies the credential against the decrypted vault and commits it. It does not navigate to the options/manager page. The master password is sent to the extension background for verification and is not returned to the website.
- On form submission, Local Vault may show a temporary save/update suggestion. Its candidate expires after five minutes. Review the editable values and explicitly confirm Save or Update.
- When a login form is embedded in an iframe, the top-level document displays the picker/save prompt; a short-lived route ties the operation to the original tab, frame, and site.

## HTTP Basic Authentication

HTTP Basic Auth uses a browser-owned authentication dialog, not an HTML form. A normal extension content script cannot set the username/password fields in that native dialog; Chrome's built-in password manager has browser-level integration that third-party extensions do not receive. Local Vault therefore gives you two explicit choices:

- **Manual entry (default):** Open the toolbar popup for the challenged host, then use **Copy username** and **Copy password** and paste them into the browser dialog. The popup makes the matching saved entry available without opening the options page.
- **Automatic answer (opt-in per saved credential):** Enable **Automatically answer browser HTTP Basic Auth prompts** for the relevant entry. Once the vault is unlocked, Local Vault supplies credentials only when exactly one opted-in entry matches the exact hostname/IP + port. This skips the native dialog rather than pre-filling its fields. If multiple entries qualify, it does not guess.

No separate website-vs-Basic-Auth login type is required. All saved credentials remain eligible for ordinary website-form autofill regardless of legacy `authType` metadata. Automatic Basic Auth is a separate per-entry behavior because it sends a credential to a browser authentication challenge without a visible field for the user to inspect.

For plain HTTP, **Allow automatic Basic Auth over unencrypted HTTP** is enabled by default for new entries as requested, but the warning remains prominent. It only matters when automatic answering is enabled. Basic Auth over HTTP is not secure: credentials can be observed on the network. Use it only for a trusted isolated LAN/test service. Existing entries keep their stored preference.

If a browser-owned Basic Auth dialog appeared while Local Vault was locked, unlock Local Vault and use the popup's **Retry automatic Basic Auth** button only for an entry that explicitly opted into automatic answering. The extension cannot pre-fill the native dialog; keep automatic answering disabled if you want to review/paste the fields yourself.

## 2.6.1: inline save/update and unified credential matching

The in-page save/update prompt now keeps the full action in the page: users can edit the username and password, confirm an Update or Save action, and enter their master password inline if the vault must be decrypted to re-encrypt the record. This flow does not open the manager/options page. Credential matching for normal forms ignores legacy login-type metadata; Basic Auth automatic response is a separate opt-in on each credential. Chromium extensions cannot fill the fields of the browser-owned HTTP Basic Auth dialog, so the toolbar popup offers copy/paste actions when automatic response is disabled.

## 2.5.2: Basic Auth over explicit HTTP opt-in and popup session resume

The toolbar popup now checks the background's temporary unlocked session when it opens. If native authentication UI closed the popup, reopening it should display a resumed, unlocked view rather than demanding the master password again. This does not persist the master password; the session remains in `chrome.storage.session` and is cleared by locking, extension reload/update, browser restart, or idle timeout. Only a selected credential is released to the popup when needed.

New HTTP Basic Auth entries default to **Allow Basic Auth over unencrypted HTTP** enabled, as requested for trusted local endpoints. The editor clearly warns that credentials are sent without transport encryption. Existing entries preserve their saved setting; use caution and leave the option disabled on public or untrusted networks. HTTPS entries do not need this checkbox. CSV exports include the setting; CSV imports respect an explicit true/false value and otherwise use the Basic Auth default.

## 2.5.3: inline unlock and Basic Auth editor defaults

When the inline picker detects a locked vault, users can enter their master password directly in the closed-shadow UI on the page. The content script sends the password only to the extension background, which verifies it through the same vault decryption logic used by the manager. The background returns a boolean result only and stores the decrypted credentials in extension session storage; the page does not receive the vault payload. For embedded login frames, inline unlock is accepted only through a short-lived route bound to the tab and the exact site requested by that frame. Once unlock succeeds, the picker immediately displays matching account labels.

Fixed the Basic Auth permission checkbox layout so the checkbox and its explanatory text remain together at narrow widths. New Basic Auth entries default to allow unencrypted HTTP, with a prominent warning. Existing records keep their saved value rather than silently enabling plaintext credential transmission during upgrade.

## Security and limitations

- Persistent vault data is encrypted with AES-256-GCM. Its key is derived with PBKDF2-SHA-256.
- Embedded-frame picker routes are short-lived, stored in `chrome.storage.session`, and bound to the originating tab, frame, and exact hostname/port. The top-level document does not receive the selected password; the extension background sends it directly to the origin frame only after the user selects a login.
- The encrypted vault is held in extension `chrome.storage.local`, not a website's `localStorage` or its ordinary site data. The unlocked credential session is held in `chrome.storage.session`, limited to trusted extension contexts. The background returns only site-matching login metadata when the picker opens; the password for one credential is returned only after that entry is selected, and only to the isolated content script running on that exact hostname and port.
- The unlocked session expires after 15 minutes without relevant activity, after manual lock, or when the browser session ends. The manager page itself locks after five minutes of inactivity.
- Save suggestions are temporarily held in session storage and expire after five minutes. They are not persisted to the encrypted vault until the user confirms saving.
- Passwords are necessarily exposed to a page when the user chooses to fill them there. A malicious or compromised site at the exact saved hostname can read a password after it is filled; only fill credentials on sites you trust. Use this extension only on a trusted device and trusted websites. On plain HTTP, Local Vault requires a separate confirmation before filling because the page/network can read the value.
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

