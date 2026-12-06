# HirzPass — AI Handoff Board

- **Last Updated By:** `@core-engineer`
- **Active Branch:** `feat/windows-hardening-web-quick-unlock` -> `main`
- **Active Goal:** Implement Windows Hello TPM NCrypt (`HIRZ-HELLO-V2\0`), `hello_remove`, `PROMPT` poison recovery, backup dir pinning & reparse/AppData hardening, Web Quick Unlock, CSP `frame-src`/`frame-ancestors 'none'`, ownership check unification, and Windows session lock guard.
- **Changed Files:** `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/capabilities/main.json`, `src-tauri/tauri.conf.json`, `src-tauri/src/main.rs`, `src-tauri/src/windows_consent.rs`, `src-tauri/src/windows_hello.rs`, `src-tauri/src/windows.rs`, `crates/vault-desktop-store/src/platform.rs`, `crates/vault-desktop-store/src/client.rs`, `crates/vault-desktop-store/tests/storage.rs`, `web/index.html`, `web/style.css`, `web/src/crypto/quick-unlock.js`, `web/src/crypto/passkey.js`, `web/src/storage/device-backup.js`, `web/src/app.js`, `tests/auth-security.test.mjs`, `tests/pwa-e2e.py`, `docs/HANDOFF.md`
- **Status:** JS tests (`test:totp` 3/3, `auth-security.test.mjs` 10/10), `esbuild` bundle check (`app.js`/`auth.js`), and `py_compile tests/pwa-e2e.py` passed. Rust/Cargo/MSVC, `wasm-bindgen`, and Playwright are not installed on this host, so `cargo test`/`cargo check`/`test:wasm`/`npm run build`/`test:e2e` require CI or a host with Rust+MSVC.
- **Open Blockers:** Local Rust/WASM/Playwright verification unavailable on this host.
- **Next Recommended Tier:** `@security-auditor` / Tier 4 review and CI `verify` + `desktop.yml` validation.
