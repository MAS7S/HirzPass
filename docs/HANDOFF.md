# HirzPass — Handoff

- Active goal — verify passkey interoperability on `codex/passkey-interop` from `2aedc60` after PR #40 merged.
- Android changes — NativePasskeys, SiteCredentialService, SiteCredentialAuth, PasskeyAssetStatements, app/build.gradle and PASSKEY_PROVIDER_REGISTRATION.md.
- Rust changes — vault-core WebAuthn and synchronized credential modules, vault-wasm bindings, vault-core/Cargo.toml and Cargo.lock.
- Web changes — app.js, crypto/{passkey,site-passkey,worker}.js and package.json. The Java bridge already forwards the complete JSON.
- Follow-up on PR #40 — serialize local HTTPS client data with literal slashes. Default omitted RP IDs only from verified browser origins in both ceremonies.
- Tests — NativePasskeyIdentityTest, PasskeyCeremonyTest, PasskeyInteropTest, tests/passkey-interop.mjs and tests/passkey-provider.test.mjs.
- Added SimpleWebAuthn Server as a test-only dependency in package.json and package-lock.json.
- Independent RP verification passed for all three algorithms with browser and APK origins. Kotlin and WASM also signed each other's temporary credentials.
- Status — ES256, Ed25519 and RSA-2048 creation and signing, legacy ES256, browser hashes, native DAL, credProps, none attestation and backup flags covered.
- Local verification passed — 15 release Rust tests, optimized WASM, 50 Node/WASM tests, 15 additional Node tests and npm run build.
- Android verification passed — Capacitor sync, 71 debug unit tests and assembleDebug. No live RP or physical-device validation.
- Unsigned assembleRelease passed with Kotlin metadata warnings from R8 8.13.6. Check the Android toolchain versions before publishing.
- Limits — platform credentials only. A roaming-only request or a server requiring attestation evidence cannot be satisfied.
- Next tier — Tier 4 Antigravity for security review and PR checks in ci-release.yml before merge.
