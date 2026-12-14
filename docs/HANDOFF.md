# HirzPass — Handoff

- Goal: Fix `:app:compileReleaseJavaWithJavac` compilation error in `HirzDevicePlugin.java` introduced in Stage 1 (`323e4c9`).
- Branch `fix/android-device-plugin-jsonarray` starts from `main` at `c691535`.
- Root cause: `NativeVault.pending(profile)` returns `org.json.JSONArray`, so `(profile == null || profile.isEmpty()) ? new JSArray() : store.pending(profile)` resolved to `JSONArray` and could not be assigned to `JSArray changes`.
- Fix: Imported `org.json.JSONArray` in `android/app/src/main/java/app/hirz/vault/HirzDevicePlugin.java` and changed `changes` at line 213 to `JSONArray` (matching `new JSArray()` -> `new JSONArray()`).
- Regression check: Added check in `tests/android-stage1.test.mjs`.
- Next: Run `verify` on PR and `:app:testDebugUnitTest :app:assembleRelease` after merging to `main`.
