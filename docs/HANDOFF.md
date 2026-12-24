# HirzPass handoff

- Active goal: Settings is regrouped into ten cards, on branch `settings-reorganization` (draft PR, not merged). Sub-pages: `authenticator-settings`, `password-recovery`, `device-backup`. Icons are Tabler outline files (`icon-tabler-*.svg`, stroke 1.7, 24px), one per option; `web/tests/settings-ui.py` checks order, icons and card layout. Follow the PR checks for `cloud_test` and `shared_recovery_test`; next model tier: 1.
- One recovery code per vault (#131) is merged and live since 2026-12-24: rules, web app and release v0.2.81. Branch `recovery-code-test-checks` only strengthens its browser test.
- Changed files: `crates/vault-core/src/recovery.rs`, `crates/vault-wasm`, `crates/hirz-desktop`, `firestore.rules`, `web/src/sync/firebase.js`, `web/src/crypto/vault-revision.js`, `web/` (dialogs, `recovery-code.js`, translations), `ci-release.yml`, tests, README.
- Codes are 24 characters (120 bits) through Argon2id with a random salt. Version 2 wrappers bind the vault id, wrapper version and salt. Version 1 (64-digit) wrappers stay on their device until replaced and are never uploaded.
- Synced vaults keep the wrapper in the header's optional `recovery` map. A new one is written with the rotated header in one transaction, only after "I saved it". `remoteVaultPatch` copies it to every device.
- `recoveryNotice` on the local profile asks for a new code: `lost`, `used` (every unlock) and `missing` (until the user closes the screen, once per device).
- `shownCode` on the local profile holds the nonce of the last code on screen, never the code. It lets the next unlock say whether that code is on, off or still unknown after a lock, restart or lost reply.
- Open from the review (4, low): devices do not notice when the server returns an older header and wrapper together.
- `shared_recovery_test` failed at random because its `cut_off` helper went offline again when the old page retried a save during the restart. Fixed in the helper. If the network drops while the browser still reports online, using a recovery code shows the generic error instead of a connection message (low, open).
- Pull requests that touch the core now build the Android debug app, and the Windows installer check carries the real web app instead of a placeholder.
- Copying a verification code after device verification was broken since the first release (missing record argument). Fixed here.
- Web, Windows and Android app backups do not contain the recovery wrapper. Only files exported by the older native desktop app (`crates/hirz-desktop`) open with a recovery code.
- Not tried by hand in the installed Windows or Android apps. `crates/hirz-android` does not compile on `main` either (`jni` API change) and no build uses it.
- The `emailMask` record type stays in the web worker and extension on purpose, so old vaults, sync and backups still open.
- From #127/#128: follow the `build_windows` run on `main` and confirm the release has its Windows installer. Interactive Setup pages, taskbar and Start menu appearance are not checked on a physical PC.
- Keep `productName`, `identifier`, `currentUser` and the `hirz` publisher unchanged: they name the keys and folders released versions use.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
