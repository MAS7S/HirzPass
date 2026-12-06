# GEMINI.md — Operational Guide & Permanent Project Rules (HirzPass)

This file defines the permanent architecture, security boundaries, build pipelines, and collaboration workflow for **MAS7S/HirzPass**. Follow it alongside [`AGENTS.md`](./AGENTS.md) and [`docs/HANDOFF.md`](./docs/HANDOFF.md).

## 1. Architecture & Core Technologies
HirzPass is a zero-knowledge, offline-first password and passkey vault built from a shared Rust cryptographic core and unified web frontend across three platforms:
- **Core Cryptography (`crates/`):** Rust workspace (`vault-core`, `vault-wasm`) compiled to WebAssembly (`web/wasm/`) via `wasm-pack` / `wasm-bindgen`, implementing Argon2id key derivation and XChaCha20-Poly1305 authenticated encryption inside a dedicated Web Worker (`web/src/crypto/worker.js`).
- **Web / PWA (`web/`, `scripts/build-web.mjs`):** Unified HTML/CSS/ESM frontend (`web/index.html`, `web/style.css`, `web/src/`) bundled with `esbuild` into `dist/`, with offline Service Worker (`web/sw.js`), IndexedDB storage (`web/src/storage/vault-store.js`), and File System Access API device backups (`web/src/storage/device-backup.js`).
- **Android (`android/`, `capacitor.config.json`):** Capacitor 8 shell (`app.hirz.vault`) with native Java/Kotlin bridges (`HirzDevicePlugin.java`, `HirzAutofillService.kt`, `SiteCredentialService.kt`, `HirzKeyboardService.kt`, Android Keystore biometrics, SAF device backup, and strict WebView CSP injection via `scripts/android-csp.mjs`).
- **Windows Desktop (`src-tauri/`, `desktop/`):** Tauri 2 desktop application integrating native storage and Windows Hello / DPAPI protection.
- **Cloud Sync & Hosting (`firebase.json`, `firestore.rules`):** Firebase Authentication, Cloud Firestore encrypted replica sync (project `hirz-bd58e`), and Firebase Hosting.

## 2. Strict Security & Immutability Rules
- **Do NOT modify `firestore.rules`, `firebase.json`, or `.github/workflows/firebase.yml`** unless explicitly requested by the repository owner and reviewed under Tier 4 (`Antigravity / Gemini`).
- **Do NOT modify cryptographic primitives or vault format code in `crates/`** unless explicitly requested and approved with `[APPROVED-SECURITY]` on a separate feature branch with security review.
- Keep all plaintext secrets strictly inside client memory / Web Worker boundaries; never log or persist unencrypted secrets to storage or cloud sync.

## 3. GitHub Actions Build & Deployment Pipelines
- **`.github/workflows/firebase.yml` (`Verify and deploy HirzPass`):** Runs on `pull_request`, `push` to `main`, and `workflow_dispatch`. Executes TOTP, Rust/WASM, Firestore rules, and Playwright E2E checks (`verify`), and deploys `firestore:rules` + `hosting` on `main`.
- **`.github/workflows/android.yml` (`Build HirzPass for Android`):** Runs on `push` to `main` (for Android/Web/Rust changes) and `workflow_dispatch`. Runs `:app:testDebugUnitTest`, builds & signs the release APK (`HirzPass.apk`), verifies the signature, and publishes to GitHub Releases.
- **`.github/workflows/desktop.yml` (`Build HirzPass for Windows`):** Builds and packages the Windows desktop installer (`HirzPass-Setup-x64.exe`).

## 4. Approved Development & Handoff Workflow
- **Read First:** Read [`docs/HANDOFF.md`](./docs/HANDOFF.md) and [`AGENTS.md`](./AGENTS.md) before starting any task.
- **Branch & Pull Request Discipline:** Never push feature or multi-file code changes directly to `main`. Create a dedicated feature branch, open a Pull Request, and wait for `.github/workflows/firebase.yml` (`verify`) to pass before merging to `main`.
- **Mandatory Handoff:** Update [`docs/HANDOFF.md`](./docs/HANDOFF.md) (maximum 20 concise lines covering Active Goal, Changed Files, Status/Error, and Next Recommended Tier) at the end of every task or upon a Two-Strike Stop.
