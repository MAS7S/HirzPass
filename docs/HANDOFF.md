# HirzPass handoff

- Active goal: unblock the release after #127, branch `release-installer-selection`.
- Changed files: `.github/workflows/ci-release.yml`, `tests/windows-native-host.test.mjs`, this handoff.
- Status: #127 is merged and the web app deployed, but `build_windows` failed, so v0.2.78 was not published. The restored `target` cache held an old `HirzPass_0.1.0` installer and the job picked the first `.exe`. It now names the exact version it built.
- `build_windows` only runs on `main`, so follow that run after merging and confirm the new release and its Windows installer.
- Cause: the pre-release `Hirz.exe` app and an early Tauri package both used the uninstall key `Hirz`; removing one deleted the other's entry. The orphaned `Hirz.exe` has no icon, hence the blank sheet. Setup now removes that app but keeps vault data in `%LOCALAPPDATA%\Hirz`.
- Every release was stamped `0.1.0`. `build_windows` now stamps the next release number, and Setup preselects replacing files in place, because Tauri's default upgrade runs the old uninstaller, which offers to delete app data.
- `productName`, `identifier`, `currentUser` and the `hirz` publisher are unchanged on purpose: they name the keys and folders released versions use.
- `test_windows` now builds the installer and checks upgrade from the published release, registration, shortcuts, icon and uninstall.
- Icon: the owner chose to keep the shared navy icon. The Windows files already matched it and are unchanged; tests now check that every size is navy and opaque.
- Not checked on a physical PC: interactive Setup pages, taskbar and Start menu appearance.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
