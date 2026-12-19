# HirzPass handoff

- Active goal — Stage 4 Windows native host registration on codex/windows-native-host-registration from main 79003af.
- Finding — registration already exists: host `--register` CLI, NSIS post-install hook, app-start `ensure_registered_for_current_app`, `scripts/register-native-host.ps1`, canonical manifest under `%LOCALAPPDATA%\app.hirz.vault\native-host`.
- Changed files — `tests/windows-native-host.test.mjs` (new drift guard), `package.json` (`test:windows-native-host`), this handoff.
- Guard covers host name, HKCU Chrome/Edge keys, manifest path, per-user install mode, installer flags, CLI flags, extension permission.
- Status — 6 new tests pass. Not run here: cargo, Rust tests, NSIS build, extension suite (no cargo, makensis or node_modules in this worktree).
- Not changed (by owner decision) — `crates/`, Firebase files, NSIS hook. No `[APPROVED-SECURITY]` was given.
- Open risks for review:
  - Rust and PS1 fall back to the invalid origin `chrome-extension://hirzpass/` when no extension ID is known, and the extension manifest has no pinned `key`, so unpacked IDs vary. Fix needs a `crates/` change with `[APPROVED-SECURITY]`.
  - Uninstall removes registry keys but leaves the manifest JSON. Deleting it on upgrade would drop user-added origins; needs a Tauri NSIS `$UpdateMode` guard verified with a real installer build.
- Next tier — Tier 4 review and CI (`desktop`/`ci-release` Windows build). Draft PR only, no merge without owner approval.
