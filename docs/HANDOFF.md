# HirzPass — Handoff

- Goal: Stage 1 Android security hardening (H1–H4), gitignore hygiene, and cloud-backup exclusion rules.
- Branch `security/android-stage1-hardening` starts from `main` at `51120c5`.
- H1: Added `ComponentExposure.kt`; defaulted `ShizukuProvider` & `HirzQuickFillTile` disabled in `AndroidManifest.xml`; tied `LoginFocusService`, `ShizukuProvider`, and `HirzQuickFillTile` to user settings/profile state while keeping `HirzAutofillService`, `SiteCredentialService`, and `HirzKeyboardService` OS-bindable.
- H2: Encrypted `NativeVault.stage()` (`pending.*`) via `WRAP_ALIAS` (`hirz.fill.unwrap.v1`) and enforced `UserNotAuthenticatedException` + `@Throws` in `pending()`.
- H3: Removed `AutofillAuthActivity` bypass, tightened `FillPicker` window to 60s + `FillMemory.isAuthorized`, cleared `FillMemory` on `NativeVault.replace()`, and enforced `FillMemory.requireAuthorization()` in `NativeVault`.
- H4: Wired `invalidateFillSnapshot({ profile, forget: true })` in `web/src/app.js` forget/delete/reconcile flows and purged profile-scoped `pending.*`/`passkey.*`/`passkey-index.*` in `NativeVault.invalidateSnapshot`.
- Hygiene: Updated `.gitignore` & `android/.gitignore` (keeping `android/app/google-services.json` untouched locally) and added `data_extraction_rules.xml` + `backup_rules.xml`.
- Verified: 50/50 Node unit tests (`android-stage1`, `android-csp`, `totp`, `auth-security`, `import-parsers`, `hibp`, `vault-features`, `sharing-attachments`) and `esbuild` check passed locally; Android Gradle/Robolectric and Rust/WASM await hosted GitHub Actions CI.
- Next: Monitor PR CI checks (`verify`, Android unit tests & release build, WASM/Web build) before merge.
