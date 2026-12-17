# HirzPass — Handoff

- **Active Goal:** Single-click inline Windows Hello Native Messaging unlock + canonical Windows Native Messaging manifest registration (`feat/native-biometric-single-click`).
- **Changed Files:**
  - `extension/src/content/overlay.js`, `extension/src/background/index.js`, `extension/src/popup/i18n.js` (single-click badge trigger, 5m cached `nativeBiometricReady`, concurrent unlock dedupe, `.is-loading` badge state, immediate match dropdown on unlock, master password fallback without popup confirmation window).
  - `crates/hirz-native-host/src/registration.rs`, `crates/hirz-native-host/src/main.rs`, `crates/hirz-native-host/Cargo.toml`, `src-tauri/Cargo.toml`, `src-tauri/src/windows.rs`, `src-tauri/nsis/installer-hooks.nsh`, `scripts/register-native-host.ps1` (canonical `%LOCALAPPDATA%\app.hirz.vault\native-host\hirz-native-host.json`, Chrome/Edge HKCU sync across installer + app launch + PowerShell, `allowed_origins` preservation).
  - `tests/extension-security.test.mjs` (18/18 tests pass).
- **Build & Verification:** `npm run build`, `npm run build:extension` (OAuth + extension API key), `tests/extension-security.test.mjs` (18/18), `tests/totp.test.mjs` (3/3), `tests/android-csp.test.mjs` (6/6), and PowerShell parser check all pass locally. `cargo` is not installed locally, so `hirz-native-host` / `hirz-windows` Rust compilation and `--locked` CI checks run on GitHub Actions.
- **Recommended Next Tier:** Review & merge Draft/PR on GitHub, then watch `verify` + `build_windows` workflows on `main`.
