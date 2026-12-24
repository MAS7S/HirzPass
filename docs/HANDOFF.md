# HirzPass handoff

- Active goal: remove Email Masking, branch `remove-email-masking`. The owner does not own `hirzmask.app`, so no address may be created on it.
- Changed files: `web/` (tool, dialog, translations, icon, contact details generator), `extension/` (item warning), `crates/hirz-desktop/src/main.rs` (menu label), tests, this handoff.
- Status: the generator, form and text are gone. `web/src/tools/undelivered-email.js` only detects saved addresses and drives the warning in the app and extension.
- The `emailMask` record type stays in the web worker and extension on purpose, so old vaults, sync and backups still open. Those records are listed read-only under Tools, only in vaults that have them.
- Not run locally: Playwright E2E, Firestore, Windows and Android builds. CI covers them.
- From #127/#128: follow the `build_windows` run on `main` and confirm the release has its Windows installer. Interactive Setup pages, taskbar and Start menu appearance are not checked on a physical PC.
- Keep `productName`, `identifier`, `currentUser` and the `hirz` publisher unchanged: they name the keys and folders released versions use.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
