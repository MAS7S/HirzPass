# HirzPass — AI Handoff Board

- **Last Updated By:** `@core-engineer`
- **Active Branch:** `fix/windows-hello-null-mut` -> `main`
- **Active Goal:** Fix `E0308` pointer mutability mismatch in `src-tauri/src/windows_hello.rs` (`run_decrypt` `match` arms `*const c_void` vs `*mut c_void`) so `desktop.yml` `npx tauri build --ci --bundles nsis` passes.
- **Changed Files:** `src-tauri/src/windows_hello.rs`, `docs/HANDOFF.md`
- **Status:** Hotfix committed locally on `fix/windows-hello-null-mut` (unpushed); PR #9 hardening already merged to `main` (`1783de0`).
- **Open Blockers:** Local Rust/MSVC toolchain unavailable on this host; verify via GitHub Actions `verify` + `desktop.yml`.
- **Next Recommended Tier:** `@security-auditor` / `@release-manager` to push, open PR, merge after `verify`, and publish the Windows `.exe`.
