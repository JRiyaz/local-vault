# Changelog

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
