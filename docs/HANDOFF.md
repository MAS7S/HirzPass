# HirzPass — AI Handoff Board

- **Last Updated By:** `@core-engineer`
- **Active Branch:** `feat/web-quick-unlock-splash` -> `main`
- **Active Goal:** Match Web/PWA biometric Quick Unlock splash screen (`#unlock-splash`) to Android's `#000000` UX and eliminate `"Invitation required"` / `"Unlock your vault"` flashes and auth/visibility race conditions.
- **Changed Files:** `web/style.css`, `web/src/crypto/quick-unlock.js`, `web/src/app.js`, `tests/auth-security.test.mjs`, `tests/pwa-e2e.py`, `docs/HANDOFF.md`
- **Status:** Implemented and locally verified (unit tests, esbuild check, Python compile) on `feat/web-quick-unlock-splash` (unpushed).
- **Next Recommended Tier:** `@security-auditor` / `@release-manager` to review, push, and verify CI (`verify` + `pwa-e2e.py`).
