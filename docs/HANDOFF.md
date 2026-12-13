# HirzPass — Handoff

- Active goal: shared Settings, Profile and Browse/Tools UI cleanup for web, Android and Windows.
- Branch: `fix/settings-navigation-import-layout`, based on `main` at `6c76b1b`.
- UI changes: `web/index.html`, `web/src/app.js`, English/Arabic locales, `web/style.css`.
- Data management has Import/Export only. Import detects Chrome CSV, Bitwarden JSON/CSV and encrypted HirzPass backups.
- Automatic device backup has its title and Choose folder only; choosing again replaces the destination.
- Settings stays behind child dialogs; Android back follows modal opening order. Root Settings returns Home.
- The app header has the brand and cloud button only. Language remains in the existing Settings selector.
- Profile retains avatar/email and four dark rows: Switch account, Settings, Lock app, Log out (red).
- Browse has a full-width dark container reaching fixed bottom navigation, nine charcoal cards and two equal columns.
- Browse/Tools have white titles on black without the app/account header; Tools keeps its five cards.
- Receive shared item remains inside Shared Items. Account administration remains available on the locked screen.
- Tests: updated `tests/pwa-e2e.py`; added `web/tests/settings-ui.py` with local and `--accounts` emulator modes.
- Passed builds: release WASM with pinned Binaryen, web bundle and emulator bundle.
- Passed: 41 WASM/feature tests, TOTP, Android CSP, 14 Rust tests and 12 unchanged Firestore rules tests.
- Passed all eight local browser groups, four viewport layouts, encrypted/plaintext imports, Android back and authenticated Profile/cloud actions.
- Exact limitation: the Google sign-in browser check timed out waiting for its popup, as documented on the baseline. Verified email-account actions passed.
- No changes to crates, Firestore rules, Firebase config, native sources or workflows. Next: Tier 4 review; existing main workflow releases all three platforms.
