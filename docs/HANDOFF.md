# HirzPass — Handoff

- Goal: Fix intermittent `pwa-e2e.py` `device_backup_test` restore failure on `main`.
- Branch `fix/restore-store-init-race` starts from `main` at `323e4c9`.
- Root cause: `start()` in `web/src/app.js` unhid `#import` during `updateInterfaceLanguage()` -> `renderLocked()` before `openVaultStore()` resolved and disabled only `#unlock-submit`; a fast restore submit on a fresh browser context hit `store.install()` while `store` was still `undefined`, throwing `TypeError` (`error.generic`).
- Fix: Added shared `ensureStore()` initialization promise in `web/src/app.js`, disabled `#import` alongside `#unlock-submit` until `reloadProfiles()` completes, awaited `ensureStore()` inside `restore-form` and `unlock-form`, and guarded missing backup file input.
- Regression check: Added startup/restore store-readiness check in `tests/auth-security.test.mjs`.
- Next: Open PR to `main` and verify hosted GitHub Actions `verify` (`pwa-e2e.py`, WASM, Android) passes.
