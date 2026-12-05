# HirzPass

**HirzPass** is a local-first, zero-knowledge password manager built with a **Rust/WebAssembly** cryptographic core. Designed for speed, privacy, and cross-platform consistency, it runs natively on **Android**, **Windows**, and the **Web (PWA)** with full **English and Arabic (RTL/LTR)** support and optional end-to-end encrypted cloud synchronization.

---

## Key Features

* **Zero-Knowledge Encryption:** All vault data is encrypted and decrypted locally on your device. Your master password never leaves your device and is never sent to any server.
* **Cross-Platform Experience:** Unified interface and cryptographic core across Web (PWA), Android (Capacitor), and Windows (Tauri).
* **Hardware-Backed Unlock:** Supports Android `BiometricPrompt` with `CryptoObject` and `StrongBox` hardware backing (when available), Windows Hello, and WebAuthn PRF passkeys.
* **Autofill & Passkeys:** Native Android Autofill service and Passkey support for seamless, secure sign-ins across apps and browsers.
* **Built-in 2FA (TOTP):** Generate and manage time-based one-time passwords directly inside your encrypted vault.
* **Offline-First & Encrypted Sync:** Works completely offline using local encrypted storage, with optional conflict-aware synchronization via Firebase Firestore.
* **Encrypted Backups:** Export and import authenticated encrypted backups, with support for automatic rotating local backups on supported browsers.
* **Bilingual & Adaptive UI:** Instant switching between English and Arabic with automatic layout direction (LTR/RTL) that persists offline.

---

## Security Architecture

HirzPass is engineered to minimize attack surfaces across memory, storage, and transport layers:

* **Key Derivation:** Uses **Argon2id (v1.3)** with 64 MiB memory, 3 iterations, and 1 lane to derive a 256-bit wrapping key from your master password and a random 128-bit salt.
* **Authenticated Encryption:** Protects every vault record and header with **XChaCha20-Poly1305** using a random 256-bit data key and fresh 24-byte nonces.
* **Tamper Protection (AAD):** Every encrypted envelope binds its Authenticated Associated Data (AAD) to the vault ID, record ID, revision number, and domain context.
* **Memory & Session Hygiene:** Sensitive key material is managed in Rust using the `zeroize` crate and wiped immediately upon locking. The app enforces automatic background locking, clipboard auto-clearing (15s default), `FLAG_SECURE` screen-capture protection on Android, and disabled OS cloud backups.
* **Hardened Runtime:** Android builds enforce strict local WebView Content Security Policy (CSP), main-frame origin checks, R8 code shrinking, and stripped Rust/WASM release binaries.

---

## Supported Platforms

| Platform | Technology | Highlights |
| --- | --- | --- |
| **Web (PWA)** | HTML/JS + Rust/WASM | Offline Service Worker, IndexedDB storage, WebAuthn PRF unlock |
| **Android** | Capacitor + Native Kotlin/Java | `BiometricPrompt` (`CryptoObject`/StrongBox), Autofill, Passkeys, `FLAG_SECURE` |
| **Windows** | Tauri + WebView2 | Native x64 installer, DPAPI-protected local storage, Windows Hello integration |

---

## Project Structure

```text
crates/
  vault-core/          Core Rust encryption, KDF, password generator, and backups
  vault-wasm/          WebAssembly bindings for JavaScript/Web Worker
web/
  src/crypto/          Dedicated Web Worker and session management
  src/storage/         IndexedDB encrypted stores and transactions
  src/sync/            Sync coordinator and Firebase Firestore adapter
  src/locales/         English and Arabic localization catalogs
  src/app.js           Shared application interface
android/               Capacitor Android project, Autofill, Passkeys, and Biometrics
desktop/               Tauri Windows desktop application
scripts/               WASM build and asset packaging scripts
tests/                 Rust, WASM, Firestore rules, and Playwright E2E tests
firestore.rules        Strict ownership, schema, and revision security rules
```

---

## Local Development

### Prerequisites
* **Node.js** 24+
* **Rust** (managed via `rust-toolchain.toml`)
* **Python 3** (for local preview server)

### Build & Run
```bash
npm ci
cargo install wasm-bindgen-cli --version 0.2.130 --locked
./scripts/build-wasm.sh
npm run build
npm run dev
```

Open the local URL printed in your terminal. Once loaded, the Service Worker caches the application shell and WASM binary for offline use.

---

## Verification & Testing

Run the full test suite covering the Rust core, WASM bindings, Firestore security rules (requires Java 21 for the Firebase Emulator), and end-to-end browser workflows:

```bash
cargo test --workspace --release --locked
npm run test:wasm
npm run test:firestore
npm run build && npm run build:emulator
npm run test:e2e
```

---

## Documentation

For deeper technical specifications, protocol details, and deployment instructions, see the project documentation:
* `docs/SECURITY.md` — Detailed cryptographic specification, AAD layout, and threat model.
* `docs/DEPLOYMENT.md` — Firebase Hosting, Firestore rules, OAuth configuration, and CI/CD workflows.
