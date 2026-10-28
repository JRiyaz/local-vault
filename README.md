# Local Vault 2.5.2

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

## Save a login from a website

- After entering a password in a normal website form, the in-page picker offers **Save / update this login**. It queues the form values securely in extension session storage and opens the manager for review; the main-page picker handles this flow for embedded login frames too.
- When a password form is submitted, Local Vault temporarily queues a suggestion for up to five minutes and displays **Review and save login** in the top-level page, including when the form is embedded.
- A suggested login is not added automatically. Confirm the values in the extension manager and choose Save or Update. If a matching site + username exists, its record is preselected for updating; review the password before saving.
- The extension can only capture HTML form values exposed to its content script. It cannot read browser-native authentication dialogs or website fields that are outside its frame/site access.

## HTTP Basic Authentication

HTTP Basic Auth uses a browser-owned authentication dialog, not an HTML form, so a content-script picker cannot appear inside it. To use Basic Auth:

1. Open the password manager and add a record for the exact hostname/IP and port.
2. Choose **HTTP Basic Auth (browser dialog)** as the login type and save it.
3. Unlock Local Vault. When a Basic Auth challenge appears, the extension automatically answers it only if exactly one Basic Auth record matches that exact hostname/IP:port and the vault is unlocked.
4. For HTTP (not HTTPS), new Basic Auth entries have **Allow Basic Auth over unencrypted HTTP** enabled by default to support trusted local endpoints. The editor shows a warning because Basic Auth over HTTP is not secure: credentials can be observed on the network. Leave it disabled for public or untrusted networks. Existing entries retain their saved setting.
5. If the vault was locked when the native browser dialog first appeared, unlock Local Vault and then use **Retry Basic Auth on this page** in the popup (or close the auth dialog and refresh). The browser-owned dialog cannot host an extension picker. If multiple entries match the same host:port, the extension will not guess between them.

This is an explicit per-record choice because Basic Auth credentials may be released to a request without a visible HTML field or credential picker. Basic Auth support requires a recent Chromium browser with Manifest V3 `webRequestAuthProvider` support (Chrome 108+).

## 2.5.1: active-tab session refresh

When the toolbar popup unlocks or locks the vault, it now sends `localVault:sessionChanged` to the active tab using `chrome.tabs.sendMessage`, rather than `chrome.runtime.sendMessage` (which targets extension contexts and does not reliably notify page content scripts). The popup verifies that the background worker accepted and can read the unlocked session before displaying the unlocked state. If inline matching fails, the picker now reports a useful reason and includes a Retry action instead of only saying “unavailable on this page.”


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

