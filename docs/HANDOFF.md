# HirzPass — Handoff

- Active goal — Align Rust passkey registration with Android on codex/unify-passkey-aaguid. Owner granted [APPROVED-SECURITY].
- Changed — crates/vault-core/src/{webauthn,passkey_credential}.rs and tests/passkey-provider.test.mjs.
- Both registration paths use HIRZPASS_AAGUID at authData[37..53]. Counter, assertions, stored keys and vault format are unchanged.
- Verified generated WASM bytes against NativePasskeys.kt for ES256, EdDSA and RS256. UUID 8f92fe5b-d775-4f7b-856c-e3c4187bb608.
- Passed locally — 46 Rust tests, 65 Node/WASM tests, 12 Firestore tests and Chromium E2E.
- Built release WASM, standard/production/emulator web bundles and Windows x64 NSIS. Two existing unused-function warnings.
- Both edited Rust files pass rustfmt. Workspace formatting differences remain in unrelated files.
- Android Gradle build deferred to GitHub by owner. ci-release.yml runs verify on PRs and Android on main.
- Next tier — Tier 4 Antigravity / Gemini to review byte order, registration scope and provider identification before merge. Check CI verify.
