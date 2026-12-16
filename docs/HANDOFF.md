# HirzPass — Handoff

- **Active Goal:** Phase 2 MV3 Browser Extension (`feat/browser-extension-phase2`) implemented, security-audited, built, and opened as a Draft PR awaiting user review.
- **Changed Files:** `extension/manifest.json`, `extension/popup.html`, `extension/popup.css`, `extension/offscreen.html`, `extension/src/core/*`, `extension/src/background/index.js`, `extension/src/content/*`, `extension/src/offscreen/index.js`, `extension/src/popup/*`, `scripts/build-extension.mjs`, `tests/extension-security.test.mjs`, `docs/HANDOFF.md`.
- **Key Features:** Closed Shadow DOM inline autofill + `Ctrl+Shift+L`, anti-phishing eTLD+1 domain matching, popup "Matching for this site" section, Auto-Save/Update banner & in-popup Add/Edit with immediate Firestore sync + offline encrypted outbox, live 6-digit TOTP + 30s countdown + page fill, WASM Password Generator + insert, 30s clipboard auto-clear via MV3 offscreen document, EN/AR i18n.
- **Security Audit:** Approved by `security-auditor` (`frameId: 0` top-frame fill isolation, authoritative `sender.url`, `entry.candidateId` tamper check, zero-knowledge storage/RAM hygiene).
- **Protected Areas:** `web/`, `android/`, `src-tauri/`, `crates/`, `firebase.json`, `firestore.rules`, `.github/` untouched.
- **Recommended Next Tier:** Tier 4 / User Review — test `dist-extension/` locally and approve merge into `main`.
