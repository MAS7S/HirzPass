# HirzPass — AI Handoff Board

- **Last Updated By:** Release Manager (PR & CI Delivery)
- **Active Branch:** `feat/unify-windows-web-ux` -> `main`
- **Active Goal:** Unify Windows and Web quick unlock (Windows Hello / passkey), automatic device backup, theme sync, and Settings UX with Android.
- **Changed Files:** `web/index.html`, `web/style.css`, `web/src/app.js`, `web/src/auth.js`, `web/src/locales/*.json`, `web/src/storage/device-backup.js`, `src-tauri/*`, `tests/pwa-e2e.py`
- **Security Audit:** APPROVED (`@security-auditor`) + Visual Approval (`User`)
- **Status:** Staging PR to `main` and running CI verification (`firebase.yml`), followed by Web, Windows, and Android release builds.
- **Open Blockers:** None (Firebase config/rules and `crates/` untouched).
- **Next State:** Merge PR to `main` after `verify` passes and deliver Web Hosting URL, Windows `.exe`, and Android `.apk`.
