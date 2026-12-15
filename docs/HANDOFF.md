# HirzPass — Handoff

- Active goal — fix passkey registration and subsequent assertions on `codex/passkey-registration-compat` from `237a98e`.
- Android changes — NativePasskeys, SiteCredentialService, SiteCredentialAuth, PasskeyAssetStatements, app/build.gradle and PASSKEY_PROVIDER_REGISTRATION.md.
- Rust changes — vault-core WebAuthn and synchronized credential modules, vault-wasm bindings, vault-core/Cargo.toml and Cargo.lock.
- Web changes — app.js, crypto/{passkey,site-passkey,worker}.js and package.json. The Java bridge already forwards the complete JSON.
- Tests — NativePasskeyIdentityTest, PasskeyCeremonyTest and tests/passkey-provider.test.mjs.
- Status — ES256, Ed25519 and RSA-2048 creation and signing, legacy ES256, browser hashes, native DAL, credProps, none attestation and backup flags covered.
- Local verification passed — 15 release Rust tests, optimized WASM, 49 Node/WASM tests, 15 additional Node tests and npm run build.
- Android verification passed — Capacitor sync, 70 debug unit tests and assembleDebug. No live RP or physical-device validation.
- Limits — platform credentials only. A roaming-only request or a server requiring attestation evidence cannot be satisfied.
- Next tier — Tier 4 Antigravity for security review and PR checks in ci-release.yml before merge.
