# HirzPass handoff

- Active goal: Windows installer registration, clean upgrades and purple icon, branch `windows-installer-registration-icons`, draft PR against `main`.
- Changed files: `src-tauri/icons/*`, `src-tauri/nsis/installer-hooks.nsh`, `scripts/verify-windows-installer.ps1` (new, CI only), `tests/windows-native-host.test.mjs`, `.github/workflows/ci-release.yml`, this handoff.
- Cause: the pre-release `Hirz.exe` app and an early Tauri package both used the uninstall key `Hirz`; removing one deleted the other's entry. The orphaned `Hirz.exe` has no icon, hence the blank sheet. Setup now removes that app but keeps vault data in `%LOCALAPPDATA%\Hirz`.
- Every release was stamped `0.1.0`. `build_windows` now stamps the next release number, and Setup preselects replacing files in place, because Tauri's default upgrade runs the old uninstaller, which offers to delete app data.
- `productName`, `identifier`, `currentUser` and the `hirz` publisher are unchanged on purpose: they name the keys and folders released versions use.
- `test_windows` now builds the installer and checks upgrade from the published release, registration, shortcuts, icon and uninstall.
- Icons: `web/icons/` (and the live site, Android and extension) are navy; only the older installed PWA is purple. The Windows icon was redrawn from that purple artwork. Owner to decide whether the others should follow.
- Not checked on a physical PC: interactive Setup pages, taskbar and Start menu appearance.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
