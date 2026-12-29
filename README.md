<img src="web/icons/logo/icon.svg" width="96" height="96" alt="">

# HirzPass

**HirzPass (Hirz)** is a password and passkey vault that encrypts everything on your own device, works offline, and can sync an encrypted copy between your devices.

## What makes Hirz different

- **One encryption core everywhere.** The web, Windows and Android apps and the browser extension all encrypt your vault with the same Rust code, compiled to WebAssembly.
- **The cloud only stores encrypted items.** Your master password and vault key are never sent to the server. The names, usernames, passwords and notes in your vault are encrypted before they are uploaded.
- **It works offline.** Your vault is stored on your device. You can open it and change it without a connection, and sync later.
- **You decide sync conflicts.** If the same item changed on two devices, the app shows you both versions and lets you choose.
- **Its own Android keyboard.** When normal autofill does not appear, you can fill logins from the Hirz keyboard or a Quick Settings tile.
- **English and Arabic.** The apps support both languages, with full right-to-left layout for Arabic.

## Features

### Vault

- Save passwords, passkeys, secure notes, credit cards, contact info and documents such as ID cards, passports and contracts.
- Organize items with folders, search, sorting and custom fields.
- Attach encrypted files: up to 2 MB per file, 5 files and 5 MB per item.
- See and restore up to 15 previous passwords for each login.
- Restore deleted items from Trash for 30 days.
- Get in-app reminders before a document expires.

### Passwords and codes

- Generate random passwords (8 to 256 characters) or passphrases made of words.
- Find weak, reused and old passwords. This check runs on your device.
- Check passwords against known data breaches with Have I Been Pwned. Only the first 5 characters of each password's SHA-1 hash are sent.
- Store two-factor (TOTP) keys and show their codes. You can add a key by scanning a QR code.

### Unlocking

- Unlock with your master password (at least 15 characters).
- Unlock faster with Android biometrics, Windows Hello, or a passkey in browsers that support the WebAuthn PRF extension.
- Create a recovery code in Settings, in case you forget your master password. For a synced vault it works on any device after you sign in. Otherwise it works on the device where you created it.

### Autofill

- **Android:** fill and save logins in apps and browsers, use passkeys (Android 14 or later), or fill from the Hirz keyboard.
- **Browser extension:** fill logins, offer to save new ones, generate passwords, copy two-factor codes, and create and use passkeys on websites. It only suggests a login when the site address matches the saved one.
- **Android card reader:** read a card's number and expiry date with NFC when you add a card.

### Backup, import and sharing

- Export an encrypted backup, check that it opens correctly, and restore it.
- Save automatic encrypted backups to a folder you choose. The app keeps the last two copies. On the web, this needs a browser that supports folder access.
- Import from Chrome (CSV), Bitwarden (CSV or unencrypted JSON) or a HirzPass backup, with duplicate detection.
- Share one item as an encrypted text package, locked with a separate key or passcode. You send the package and the key yourself. You cannot take back a copy that someone has already opened.
- Export an encrypted emergency kit for a person you trust. Anyone who has both the kit and its passphrase can open it at any time.

## Supported platforms

| Platform | Requirements | How you get it |
| --- | --- | --- |
| Web | A modern browser. Can be installed as an app. | [hirz-bd58e.web.app](https://hirz-bd58e.web.app) |
| Windows | 64-bit Windows | Installer in [Releases](https://github.com/MAS7S/HirzPass/releases/latest) |
| Android | Android 7.0 or later. Autofill needs Android 8.0, and passkeys need Android 14. | APK in [Releases](https://github.com/MAS7S/HirzPass/releases/latest) |
| Browser extension | Chrome or Edge | Build from source |

## How your data is protected

1. **Your master password becomes a key.** The app uses **Argon2id** (version 1.3, 64 MiB of memory, 3 passes, 1 lane) with a random 128-bit salt. This makes guessing passwords slow.
2. **That key protects your vault key.** Each vault has its own random 256-bit key, stored only in encrypted form.
3. **The vault key encrypts every item.** The app uses **XChaCha20-Poly1305** with a new random 192-bit nonce each time. It also detects if an encrypted item was changed or swapped with another one.

Other parts of the app use these algorithms:

| Part | Algorithms |
| --- | --- |
| Shared items and emergency kits | AES-256-GCM. A passcode or passphrase is turned into a key with PBKDF2-HMAC-SHA-256 (600,000 rounds). |
| Recovery code | 120-bit random code, turned into a key with Argon2id (same settings as the master password) and its own random salt. Synced vaults store only the vault key encrypted with it, never the code |
| Android biometric unlock | AES-256-GCM key in secure hardware through Android Keystore. It uses StrongBox when available. |
| Android autofill data | AES-256-GCM and RSA-2048 (OAEP) keys in Android Keystore |
| Windows Hello unlock | RSA-2048 key held by Windows Hello or the TPM |
| Windows local files | Windows Data Protection API (DPAPI), on top of the vault encryption |
| Passkeys for websites | ES256, EdDSA (Ed25519) or RS256 signatures |

The apps also:

- lock after 5 minutes without activity, and when you leave the app. You can change both settings.
- clear copied secrets from the clipboard after 15 seconds by default, when the system allows it.
- block screenshots by default on Android and Windows.
- add a growing delay after repeated wrong master passwords.

### What is not hidden

- The sync service can see your account email, random vault and item IDs, the size of encrypted items, and when they change.
- To show website icons, the app may ask the website, Google or DuckDuckGo for an icon. This reveals the site's domain name. You can turn it off in Settings.
- While your vault is unlocked, a harmful program on your device may be able to read it.
- If you lose your master password and have no recovery code or working device unlock, nobody can open your vault for you.

## Screenshots

<!-- SCREENSHOTS: add images here, for example:
![Home screen](docs/screenshots/home.png)
![Password generator](docs/screenshots/generator.png)
![Android autofill](docs/screenshots/android-autofill.png)
-->

_Screenshots will be added here._

## Install and run

> **Access is by invitation.** The hosted web app and the released apps ask you to sign in with a verified account that the HirzPass owner has approved. To try the app without an account, [build the web app from source](#build-from-source).

- **Web:** open [hirz-bd58e.web.app](https://hirz-bd58e.web.app). To install it, use your browser's install option.
- **Windows:** download and run `HirzPass-Setup-x64.exe` from the [latest release](https://github.com/MAS7S/HirzPass/releases/latest).
- **Android:** download `HirzPass.apk` from the [latest release](https://github.com/MAS7S/HirzPass/releases/latest) and open it. Android may ask you to allow installs from this source.

Each release lists SHA-256 checksums, so you can check your download.

After you sign in, create a vault and choose a master password. Use a different password for your sync account.

## Build from source

You need:

- Node.js 24 or later
- Rust, installed with `rustup` (the project selects the right version). On Windows, also install the Visual Studio C++ Build Tools.
- `wasm-bindgen-cli` 0.2.130
- `wasm-opt` from [Binaryen](https://github.com/WebAssembly/binaryen/releases)
- Python 3, for the local web server
- Bash, for the WebAssembly build script (Git Bash works on Windows)

### Web

```bash
npm ci
cargo install wasm-bindgen-cli --version 0.2.130 --locked
bash scripts/build-wasm.sh
npm run build
npm run dev
```

Then open `http://127.0.0.1:3000/`. This build has no cloud sync and needs no account. If `python3` is not found on Windows, run `python scripts/serve-web.py` instead of `npm run dev`.

Build the web app first. The other builds use its output.

### Browser extension

```bash
npm run build:extension
```

Open `chrome://extensions` or `edge://extensions`, turn on Developer mode, choose **Load unpacked**, and select the `dist-extension` folder. The extension needs an approved account.

Google sign-in uses the public client ID in `extension/google-oauth.json`; the build stops if it is missing. Never add a client secret to that file. Google accepts only the extension ID registered for that client, and Chrome derives the ID from the folder, so keep loading the extension from the same folder.

### Windows

Run this on Windows with the [Tauri requirements](https://v2.tauri.app/start/prerequisites/) installed:

```bash
npm run build -- --production
npx tauri build --bundles nsis
```

The installer is saved in `target/release/bundle/nsis/`. The Windows app needs the `--production` build and an approved account.

### Android

You need JDK 21, the Android SDK with NDK 28.2.13676358, and the Android targets of Rust.

```bash
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
npx cap sync android
cd android
./gradlew :app:assembleDebug
```

The APK is saved in `android/app/build/outputs/apk/debug/`.

### Tests

```bash
cargo test --workspace --release --locked
npm run test:wasm
npm run test:totp
node --test tests/native-core.test.mjs
npm run test:firestore
```

The Firestore test needs Java 21.

### Project layout

| Folder | Contents |
| --- | --- |
| `crates/` | Rust encryption core, WebAssembly bindings and Windows helpers |
| `web/` | Shared app interface, storage and sync |
| `extension/` | Browser extension |
| `src-tauri/` | Windows app |
| `android/` | Android app |
| `scripts/`, `tests/` | Build scripts and tests |
| `firestore.rules` | Access rules for the sync database |
