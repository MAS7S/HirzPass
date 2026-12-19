# HirzPass handoff

- Active goal: run the Tauri desktop app and Windows native host tests in GitHub Actions, on branch `claude/tauri-windows-ci-tests-9ae0dc` (from main 9942b09). Owner approved the plan.
- Changed files: `.github/workflows/ci-release.yml`, this handoff.
- New `changes` job (ubuntu, no checkout): lists PR files with `gh api --paginate .../pulls/N/files` (including `previous_filename`) and sets `windows=true` when Windows-relevant paths change. Always true on push to main, on workflow_dispatch, or if the API call fails.
- New `test_windows` job (windows-2022, 30 min, cache key `cargo-wintest-`, separate from build_windows' `cargo-windows-`), on PRs too:
  - writes a placeholder `dist/index.html` (needed by `generate_context!`, no WASM or web build)
  - `cargo build --release -p hirz-native-host` (the Tauri resource)
  - `cargo test --release` for vault-core, vault-desktop-store, hirz-desktop, hirz-native-host and hirz-windows, with LTO off and 16 codegen units through env vars (Cargo.toml unchanged)
  - `node --test tests/windows-native-host.test.mjs` with `MAKENSIS` pinned to the runner's NSIS 3.10; the step fails if makensis is missing, so the hook tests can't be skipped silently
  - a guard step that fails if the real Chrome/Edge `NativeMessagingHosts\app.hirz.vault` keys, leftover `HirzPassTest-*` keys, or real app-data folders exist
- `verify` also runs `npm run test:windows-native-host` (static drift checks on Linux).
- `build_windows` now `needs: [verify, test_windows]`, and its duplicate `cargo test` step is removed.
- Verified locally: YAML parses, all `needs` resolve, actions are SHA-pinned, and every bash and PowerShell run block parses. The filter was tested on PRs 55/62/64 and on sample paths. Node test: 11 passed, 1 skipped (no local makensis).
- Not verified locally: the cargo steps (no Rust or MSVC on this machine) and the workflow on a real runner.
- Status: uncommitted, awaiting owner review. Next tier: Tier 4 review, then a draft PR and check the first `test_windows` run time.
