# HirzPass — Handoff

- **Active Goal:** Phase 1 MV3 Browser Extension (`feat/browser-extension-phase1`) merged into `main` after metadata hiding, Google Sign-In, and WebAuthn PRF biometric unlock.
- **Changed Files:** `.gitignore`, `package.json`, `scripts/build-extension.mjs`, `extension/**`, `tests/extension-security.test.mjs`, `docs/HANDOFF.md`.
- **Key Features:** MV3 minimal permissions (`storage`, `alarms`, `identity`), strict CSP (`wasm-unsafe-eval`), WASM RAM-only session + `chrome.alarms` auto-lock, Firebase Auth (Email + Google `launchWebAuthFlow`) & Firestore Lite sync, hidden locked record count, and WebAuthn PRF biometric unlock.
- **Protected Areas:** `web/`, `android/`, `src-tauri/`, `crates/`, `firebase.json`, `firestore.rules`, `.github/` untouched.
- **Recommended Next Tier:** Tier 1 / Tier 3 — Phase 2 content script autofill & active-tab domain matching when ready.
