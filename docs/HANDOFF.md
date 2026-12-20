# HirzPass handoff

- Active goal: upgrade `windows` 0.62.2 -> 0.101.0 together with `windows-future` 0.3.2 -> 0.101.0, branch `windows-crates-upgrade`. Draft PR, replaces Dependabot #110 (it failed because the two crates were on different windows-core versions). Touches Windows Hello consent code, so review is self-performed unless another agent reviews it.
- Changed files: `crates/hirz-native-host/Cargo.toml`, `src-tauri/Cargo.toml`, `Cargo.lock`, this handoff.
- No local compile (no MSVC linker): CI (`test_windows`, `build_windows`) is the compiler. Fix windows 0.101 API changes in `src-tauri/src/windows_consent.rs` as CI reports them.
- Two-strike rule: if the same compile error survives two fixes, stop and report.
- Fix applied: `HRESULT::from_win32` was removed in windows-result 0.101; replaced with `from_components(1, 7, code)` (severity failure, FACILITY_WIN32) in `src-tauri/src/windows.rs`.
- Next: after green CI and merge, close Dependabot #110.
