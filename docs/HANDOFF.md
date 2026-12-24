# HirzPass handoff

- Active goal: merge the four sign-out and delete rows in Settings into two, branch `settings-session-rows`, PR against `main`.
- Changed files: `web/index.html`, `web/src/app.js`, `web/style.css`, both locale files, `web/tests/settings-ui.py`, `tests/pwa-e2e.py`, this handoff.
- `Sign out` and `Delete` open one sheet (`#session-sheet`) with a sliding Vault / Account choice. The sheet only starts the existing flows; their checks and session code are unchanged. Account is disabled when no account is signed in.
- Android and Windows use the same web UI. The extension has a single account sign-out and no vault or delete rows, so it is unchanged.
- Still open from earlier: check on `main` that the repository SBOM lists `pkg:maven` packages; owner review of the Firebase client keys in Google Cloud.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
