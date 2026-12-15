# HirzPass — Handoff

- Goal: Complete Stage 2 medium-severity security fixes on top of `main` (`992884c`) in branch `medium_severity_security_fixes`.
- Windows Hello (M-7): Removed silent `HELLO_DPAPI_MAGIC` fallback in `src-tauri/src/windows_hello.rs`; enrollment now rejects with `passkey.windowsHardwareUnavailable` when NGC and PCP hardware providers are unavailable, with unit tests + en/ar locale keys.
- Android Autofill (M-8): Inverted `AutofillDomains.kt` (and `HirzDevicePlugin.java`, `HirzAutofillService.kt`, `AutofillAuthActivity.kt`) so strict host matching with `www` equivalence is default and subdomain matching is per-domain opt-in (`subdomain_domains`), with updated JUnit/Robolectric tests.
- CSP & Headers (M-9): Tightened CSP (`frame-src 'none'`, `font-src 'self'`, `manifest-src 'self'`, removed `blob:` from Tauri `img-src`/`worker-src`) and added COOP, HSTS, and `Permissions-Policy` in `firebase.json` and `src-tauri/tauri.conf.json`.
- Sharing (M-11): Removed `senderEmail`/`recipientEmail` from the unencrypted outer `bundleObject` in `web/src/crypto/sharing.js`, raised min passcode length to 12 (`web/index.html` + locales), and fixed `parseSharePackage` object handling while preserving legacy v1 decryption compatibility.
- Supply Chain (M-6/H-6): Updated `esbuild` to `0.28.2`, moved `firebase` to `dependencies`, pinned all `uses:` in `.github/workflows/ci-release.yml` to full 40-char commit SHAs with `persist-credentials: false`, and removed unverified `privileged_apps.json` network overwrite.
- Verification: Passed all 56 Node tests (`android-csp`, `android-stage1`, `android-stage2`, `auth-security`, `import-parsers`, `hibp`, `vault-features`, `sharing-attachments`, `totp`) and `esbuild` bundle check (`app.js`, `auth.js`, 0 errors). Rust/Android unit tests pending CI (`verify` / `build_windows` / `build_android`).
- Next: Tier 4 (`Antigravity / Gemini`) — monitor PR CI checks (`verify`) before merge.
