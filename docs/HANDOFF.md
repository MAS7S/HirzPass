# HirzPass handoff

- Active goal: new recovery code, branch `recovery-code-format`. Needs an independent security review and the owner's approval before merge.
- Changed files: `crates/vault-core/src/recovery.rs` (new), `crates/vault-wasm`, `crates/hirz-desktop`, `web/` (reset and recover dialogs, `recovery-code.js`, translations), tests, README.
- Status: new codes are 24 characters (120 bits) through Argon2id with a random salt, stored as a version 2 wrapper. Version 1 wrappers still open with their 64-digit code until a reset.
- Vaults with a version 1 wrapper ask for a new code after each unlock. The new wrapper waits in `pendingRecovery` until the user confirms, then replaces the old one. In synced vaults the header rotates too, which clears codes on other devices.
- An interrupted cloud reset now keeps the old code, because the new one was never shown.
- Web, Windows and Android app backups do not contain the recovery wrapper. Only files exported by the older native desktop app (`crates/hirz-desktop`) open with a recovery code.
- Not run locally: Firestore and two-device cloud E2E, Windows app and Android builds. CI covers them. `crates/hirz-android` does not compile on `main` either (`jni` API change) and no build uses it.
- The `emailMask` record type stays in the web worker and extension on purpose, so old vaults, sync and backups still open.
- From #127/#128: follow the `build_windows` run on `main` and confirm the release has its Windows installer. Interactive Setup pages, taskbar and Start menu appearance are not checked on a physical PC.
- Keep `productName`, `identifier`, `currentUser` and the `hirz` publisher unchanged: they name the keys and folders released versions use.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
