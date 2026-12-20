# HirzPass handoff

- Active goal: browser extension showed stale vault items (web-app deletions/edits) after lock/unlock until full sign-out. Branch `extension-unlock-refresh`.
- Root cause: `hirz:unlockVault` / `hirz:unlockWithBiometric` in `extension/src/background/index.js` only synced Firestore when the local cache had no header, so the cached records (and cursor) were never refreshed on unlock.
- Fix: new `refreshCacheForUnlock()` runs the existing cursor-based `syncVaultForUser` before unlocking (password and biometric). Offline/transient errors fall back to the local cache; revoked access still clears it.
- Changed files: `extension/src/background/index.js`, this handoff.
- Status: syntax-checked only; no local WASM build (wasm-pack missing), so CI `verify` is the build/test run. Review is self-performed (touches unlock/auth path).
- Next: green CI, ask user to merge, then sync main and rebuild `dist-extension`.
