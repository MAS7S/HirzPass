# HirzPass — Handoff

- Branch `feat/unify-vault-web-ui` starts from `main` at `1dc4f86`.
- Home and the nine Browse collections share compact layouts with fixed navigation. Section options retain category filtering and Empty Trash. Receive shared item remains available from the Browse overview.
- The contact editor generates fictional values locally and preserves legacy country strings. Secure notes expand with their content. Card and note menus reuse the vault's timed clipboard clearing.
- Changes are in `web/` and the corresponding browser and feature tests. Record writes still use the existing encrypted worker. Rust, Firestore rules, CSP and workflows are unchanged.
- Native vault tests, WebAssembly, Firestore rules, and the Chromium workspace suite passed locally. This Cloud environment blocks `apis.google.com` during Google sign-in on the baseline and feature branch.
- GitHub Actions `verify` gates merging. The existing unified workflow handles the web, Android and Windows release from `main`.
