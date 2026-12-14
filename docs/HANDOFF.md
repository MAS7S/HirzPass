# HirzPass — Handoff

- Goal: Stop the focus rectangle around the last tapped control after returning to HirzPass.
- Branch `fix/resume-button-focus` starts from `main` at `1c63e73`.
- Action controls show focus cues after keyboard navigation. Bottom navigation uses an underline for keyboard focus. Pointer-driven button focus clears when the app loses or regains focus.
- Chromium coverage simulates restored focus and a forced focus-visible state after returning, then verifies keyboard navigation retains its cue.
- Changes are in `web/src/app.js`, `web/style.css`, `tests/pwa-e2e.py`, and this handoff. The existing CI workflow verifies and publishes the fix to Web, Android, and Windows.
