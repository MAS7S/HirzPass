# HirzPass — Handoff

## Android account icons

- Branch `fix/android-account-icons` starts from `main` at `b657c06`.
- `scripts/android-csp.mjs` allows the DuckDuckGo icon path in `img-src`. `web/` resolves bare website URLs and Android package URLs, reuses native and cached icons, and shows a colored initial when image loading fails.
- The CSP and browser tests cover the provider allowlist, native icons, cached site icons, and the offline fallback. The live provider is outside this Cloud environment's network allowlist.
- Rust, WASM, Firestore rules, Android unit tests, and the debug APK build passed. The browser suite passed its local scenarios. The Google sign-in check is blocked by the Cloud tunnel to `apis.google.com`, including on `main`. npm audit found zero runtime alerts and 15 existing development alerts.
- Tier 4 handles security review and unified release verification on GitHub.

## Previous workspace update

- Branch `feat/unify-vault-web-ui` starts from `main` at `1dc4f86`.
- Home and the nine Browse collections share compact layouts with fixed navigation. Section options retain category filtering and Empty Trash. Receive shared item remains available from the Browse overview.
- The contact editor generates fictional values locally and preserves legacy country strings. Secure notes expand with their content. Card and note menus reuse the vault's timed clipboard clearing.
- Changes are in `web/` and the corresponding browser and feature tests. Record writes still use the existing encrypted worker. Rust, Firestore rules, CSP and workflows are unchanged.
- Native vault tests, WebAssembly, Firestore rules, and the Chromium workspace suite passed locally. This Cloud environment blocks `apis.google.com` during Google sign-in on the baseline and feature branch.
- GitHub Actions `verify` gates merging. The existing unified workflow handles the web, Android and Windows release from `main`.
