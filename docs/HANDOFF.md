# HirzPass handoff

- Active goal: one recovery code per vault, branch `recovery-code-format`. The independent security review found five problems. 1, 2, 3 and 5 are fixed. Needs a check of the fixes and the owner's approval before merge. Rules are not deployed.
- Changed files: `crates/vault-core/src/recovery.rs`, `crates/vault-wasm`, `crates/hirz-desktop`, `firestore.rules`, `web/src/sync/firebase.js`, `web/src/crypto/vault-revision.js`, `web/` (dialogs, `recovery-code.js`, translations), `ci-release.yml`, tests, README.
- Codes are 24 characters (120 bits) through Argon2id with a random salt. Version 2 wrappers bind the vault id, wrapper version and salt. Version 1 (64-digit) wrappers stay on their device until replaced and are never uploaded.
- Synced vaults keep the wrapper in the header's optional `recovery` map. A new one is written with the rotated header in one transaction, only after "I saved it". `remoteVaultPatch` copies it to every device.
- `recoveryNotice` on the local profile asks for a new code: `lost`, `used` (every unlock) and `missing` (until the user closes the screen, once per device).
- `shownCode` on the local profile holds the nonce of the last code on screen, never the code. It lets the next unlock say whether that code is on, off or still unknown after a lock, restart or lost reply.
- Open from the review (4, low): devices do not notice when the server returns an older header and wrapper together.
- Deploy the rules before or together with the web app. Until then, saving a synced code fails and the old code stays.
- Pull requests that touch the core now build the Android debug app, and the Windows installer check carries the real web app instead of a placeholder.
- Copying a verification code after device verification was broken since the first release (missing record argument). Fixed here.
- Web, Windows and Android app backups do not contain the recovery wrapper. Only files exported by the older native desktop app (`crates/hirz-desktop`) open with a recovery code.
- Not tried by hand in the installed Windows or Android apps. `crates/hirz-android` does not compile on `main` either (`jni` API change) and no build uses it.
- The `emailMask` record type stays in the web worker and extension on purpose, so old vaults, sync and backups still open.
- From #127/#128: follow the `build_windows` run on `main` and confirm the release has its Windows installer. Interactive Setup pages, taskbar and Start menu appearance are not checked on a physical PC.
- Keep `productName`, `identifier`, `currentUser` and the `hirz` publisher unchanged: they name the keys and folders released versions use.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
