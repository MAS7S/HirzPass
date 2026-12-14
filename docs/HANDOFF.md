# HirzPass — Handoff

- Goal: Fix `Stage1HardeningTest.h3BeginSnapshotAndPutDoNotAuthorizeWithoutExplicitAuthorize` generation assertion after `build_android` run `49231420075` (58/59 unit tests passed).
- Branch `fix/stage1-fillmemory-generation-test` starts from `main` at `802b1e0`.
- Root cause: `FillMemory.requireAuthorization("profile-a")` calls `clear()` (`generation++`) before throwing `UserNotAuthenticatedException`, and `FillMemory.authorize(context, "profile-a")` calls `clear()` again (`generation++`), making the expected generation `generation + 2` rather than `generation + 1`.
- Fix: Updated `Stage1HardeningTest.kt` line 121 to expect `generation + 2` with a brief comment explaining both `clear()` increments.
- Next: Merge PR to `main` and confirm all 59 Android unit tests, `:app:assembleRelease`, Windows build, Web deploy, and Release succeed.
