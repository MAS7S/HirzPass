# HirzPass handoff

- Active goal: move the two Autofill-related rows from Settings into the Autofill sub-screen, branch `autofill-settings-rows`, PR against `main`.
- Changed files: `web/index.html`, `web/src/app.js`, `web/style.css`, `tests/pwa-e2e.py`, this handoff.
- `Automatic fill keyboard switching` and `Enable HirzPass as a passkey provider` keep their ids, markup, handlers and status refresh; only their place changed. The Autofill row now stays tappable without system autofill support (Android 7), otherwise the moved rows could not be reached there.
- Sign out / Delete (merged in #125): original icons and separate cards restored, and the sheet uses design tokens only in dark mode.
- Not checked on a physical Android device.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
