# HirzPass — Handoff

- Active goal — Native Android passkey DAL diagnosis and verification on codex/android-dal-verification from 06b7c56.
- Changed — PasskeyAppLinks.kt, PasskeyAssetStatements.kt, PasskeyDalHttp.kt, PasskeyFailure.kt and SiteCredentialAuth.kt.
- Tests — PasskeyAssetStatementsTest.kt, PasskeyDalHttpTest.kt and a timezone-stable Android passkey fixture in tests/pwa-e2e.py.
- Reproduction — A public RP returned a cross-host 301. Google reported ERROR_CODE_REDIRECT. The other host verified separately.
- v0.2.23 discarded both reasons. Root redirects now produce APP_LINK_REDIRECT with a sanitized category and status.
- Direct HTTPS verification checks the exact RP and up to ten includes under shared deadlines. No caller exceptions or RP rewrites.
- SiteCredentialService already shares INTERNET access. SiteCredentialAuth checks DAL on a worker after user verification.
- Local checks passed — 80 Android tests, debug and unsigned release builds, 15 Rust, 65 Node/WASM, 12 Firestore tests, web builds and Chromium E2E.
- On Windows set HIRZ_CHROMIUM to the installed browser for the settings tests at the end of tests/pwa-e2e.py.
- Existing R8 Kotlin metadata warnings remain. No attached device to confirm the caller's actual RP or complete a live ceremony.
- Next tier — Tier 4 Antigravity / Gemini to review redirects, fallback, include handling and privacy, then check ci-release.yml verify before merge.
