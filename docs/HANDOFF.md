# HirzPass — AI Handoff Board

- **Last Updated By:** Release Manager (Windows Hotfix & Release Delivery)
- **Active Branch:** `fix/windows-dialog-show-some` -> `main`
- **Active Goal:** Fix `windows-0.62.2` `IFileDialog::Show(Some(...))` type mismatch in `src-tauri/src/windows.rs` to complete the unified Windows/Web/Android parity release.
- **Changed Files:** `src-tauri/src/windows.rs`, `docs/HANDOFF.md`
- **Security Audit:** APPROVED (`@security-auditor`)
- **Status:** Web (`https://hirz-bd58e.web.app`) and Android (`android-v0.2.0.23`) released from PR #7; opening hotfix PR to build Windows `.exe`.
- **Open Blockers:** None.
- **Next State:** Merge hotfix PR after `verify` passes and deliver the Windows `.exe` installer release link.
