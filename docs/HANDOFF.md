# HirzPass — Handoff

- Goal: Complete remaining 3 Android security hardening items on top of `main` (`5a9e604`).
- Branch `security/android-stage2-hardening` starts from `main` at `5a9e604`.
- Clipboard: Quick-Fill password copies route through `SensitiveClipboard.copy(..., 15_000L)` in `AutofillAuthActivity.kt`; removed `hasWindowFocus()` gating in `HirzDevicePlugin.java` and `SensitiveClipboard.java`.
- HTTPS-only: Restricted `compatibilityHost`, `resolveWebOrigin`, `addressHost`, and `browserPage`/`browserHost` to `https` only and explicitly rejected `http` in `HirzAutofillService.kt` and `KeyboardSwitch.kt`.
- Browser & fillBoth guards: Upgraded `signer()` to `GET_SIGNING_CERTIFICATES`, enforced `isVerifiedBrowser` SHA-256 fingerprint checks, required unfocused visible address bars, blocked empty/insecure `origin` fallback to `compatibilityDomain`, and re-verified password node + domain after 150ms in `fillBoth`.
- Tests: Added JUnit/Robolectric coverage in `AutofillMatchingTest.kt` + `Stage2HardeningTest.kt` and Node invariant tests in `tests/android-stage2.test.mjs`.
- Next: Run `verify` on PR; `:app:testDebugUnitTest :app:assembleRelease` runs on `main` after merge.
