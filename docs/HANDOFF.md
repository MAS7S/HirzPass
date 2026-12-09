# HirzPass — AI Handoff Board

- **Last Updated By:** `Coordinator` (reviewed by `@architect` & `@security-auditor`)
- **Active Branch:** `fix/import-and-unified-release-builds` -> `main`
- **Active Goal:** Fix Chrome/Bitwarden password import across Web/Android/Windows (`lockOnHide` file-picker guard, permissive `accept`, UTF-8/UTF-16 BOM & `,`/`;`/`\t`/`sep=` parsing, header aliases, duplicate-update revision chaining, UTF-8 byte-budget clamping, immediate UI refresh) and unify `.github/workflows/ci-release.yml` so every `main` update builds Web, Android (`HirzPass.apk`), and Windows (`HirzPass-Setup-x64.exe`) fresh with zero skipping or carryover.
- **Changed Files:** `web/index.html`, `web/src/app.js`, `web/src/import/importers.js`, `web/src/crypto/password-history.js`, `.github/workflows/ci-release.yml`, `tests/import-parsers.test.mjs`, `tests/vault-features.test.mjs`, `tests/pwa-e2e.py`, `docs/HANDOFF.md`
- **Status:** Implemented and locally verified; awaiting `@security-auditor` sign-off and PR CI verification (`verify`).
- **Next Recommended Tier:** `@security-auditor` + `@release-manager` to verify PR checks and merge to `main` so unified 3-platform release runs.
