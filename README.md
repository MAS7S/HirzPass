# HirzPass Password Vault

HirzPass is a responsive, local-first progressive web app for managing passwords. It supports account management, search, categories, password generation, and encrypted backups. Cloud sync is optional and uses Firebase. The production app requires an administrator-approved Firebase account before opening, creating, or restoring a vault. The language control switches between English and Arabic on the lock screen and in the vault. HirzPass remembers the selection on each device, adjusts layout direction, and works in either language offline.

## Project structure

```text
crates/
  vault-core/            Vault encryption, password generation, and backups
  vault-wasm/            Rust bindings for JavaScript
web/
  src/crypto/            Web Worker and its session interface
  src/storage/           IndexedDB stores and transactions
  src/sync/              Sync coordination and Firebase adapter
  src/app.js             Application interface
  src/locales/           English and Arabic message catalogs
  wasm/                  Generated JavaScript bindings and WebAssembly
scripts/                 WASM build and PWA asset packaging
tests/                   WASM, Firestore, and browser checks
firestore.rules          Ownership, schema, and revision rules
firebase.json            Emulator and Firebase Hosting configuration
.github/workflows/       GitHub Actions verification and deployment
```

Desktop apps can call `vault-core` directly through Tauri. Capacitor and browser extensions can use `vault-wasm`. A dedicated Web Worker handles encryption and key derivation in the PWA. The sync coordinator accepts an adapter that reads and writes encrypted envelopes, so a Supabase adapter can use the same interface.

The sync adapter reads or creates the vault header, retrieves pages of encrypted records, and commits an update only when its predecessor matches. It receives the account ID, encrypted envelopes, and server timestamps. The UI decrypts what it needs for search and category filters in memory. A Service Worker caches the app assets and WASM for offline startup, and the web app manifest enables installation.

## Encryption format v1

- Rust generates an independent 128-bit vault ID and a 128-bit salt using the system random number generator. Each sync account has one encrypted vault. The master password is used byte for byte as UTF-8. Vault creation requires at least 15 Unicode scalar values, and the core accepts up to 1,024 bytes. Firebase sign-in supports verified Google and email/password accounts.
- Argon2id version `0x13` derives a 32-byte wrapping key using 64 MiB of memory, three passes, and one lane. XChaCha20-Poly1305 wraps a random 32-byte data key. The encrypted header holds the wrapped key. An unlocked session holds the data key in Rust memory.
- XChaCha20-Poly1305 encrypts each revision with the data key and a fresh random 24-byte nonce. The last 16 bytes of `ciphertext` are the Poly1305 tag. Authenticated associated data (AAD) binds the envelope to the vault ID, record ID, and revision.
- An active revision contains a payload of 1 to 32,768 bytes followed by `0x01`. A payload of `[0x00]` represents a deletion and syncs as an encrypted revision. The account payload is UTF-8 JSON with `title`, `username`, `password`, `url`, `notes`, and `categories`. All account fields are inside the encrypted envelope.
- Randomness comes from the operating system in native builds and `crypto.getRandomValues()` in the browser. Rust generates passwords from 8 to 256 characters, with a uniform distribution across strings that contain every selected character type.

Rust constructs AAD by concatenating the domain prefix, the version as a big-endian `u32`, the raw vault ID, and the domain-specific context.

| Domain prefix | Context |
| --- | --- |
| `password-vault/header` | Raw 16-byte salt |
| `password-vault/record` | Raw 16-byte record ID followed by the revision as a big-endian `u32` |
| `password-vault/backup` | SHA-256 digest of the backup manifest |

The Rust `zeroize` crate wipes the Argon2id workspace, wrapping key, and temporary plaintext buffers when their operations complete. `lock()` drops and wipes the data key. WASM consumes and clears the incoming `Uint8Array` secret buffers. The UI clears sensitive fields and terminates the worker on lock, sign-out, or after five minutes of inactivity. The browser manages its internal JavaScript string copies and clipboard permissions. HirzPass attempts to clear a copied password after 15 seconds or on lock if the clipboard still contains the value it copied.

## Firestore schema

Ownership is enforced by matching `request.auth.uid` against `{uid}`. The v1 vault header is immutable. An owner can read the header and query their own records. Rules validate the exact field set, types, lengths, revision sequence, and server timestamps. Deletions are synchronized as encrypted revisions, and the rules disallow physical document deletion.

| Path | Fields |
| --- | --- |
| `users/{uid}/vault/header` | `version` is `1`, `vaultId` is a 32-character lowercase hexadecimal ID, `salt` is `Bytes(16)`, `nonce` is `Bytes(24)`, `ciphertext` is `Bytes(48)`, and `createdAt` is a `Timestamp`. |
| `users/{uid}/vault/header/records/{recordId}` | `version` is `1`, `revision` ranges from `1` to `4294967295`, `nonce` is `Bytes(24)`, `ciphertext` is `Bytes(17–32785)`, and `createdAt` and `updatedAt` are timestamps. The document ID is a 32-character lowercase hexadecimal record ID. |

The adapter writes time fields with `serverTimestamp()` and converts unpadded base64url strings from JSON and IndexedDB to Firestore `Bytes`. The server can see the owner ID, record IDs, counts, revisions, envelope lengths, and timestamps. Rust authenticates encrypted contents when opening an envelope.

## IndexedDB and offline sync

The database is named `password-vault` and its schema version is `1`.

| Store | Key | Values |
| --- | --- | --- |
| `vaults` | `id` | Independent local profile ID, `header`, creation time, optional `cloud` identity, and `cursor` for the last completed page |
| `records` | `[profile, id]` | Local `envelope`, last confirmed server frame `synced`, and server frame `conflict` when a conflict exists |
| `outbox` | `[profile, id, revision]` | Pending `envelope` and its `parent` envelope, or `null` for a new entry |

1. A user can open an existing local vault offline, link a local vault to a sync account, or download the cloud vault header on another device and unlock it with the master password. The adapter verifies the account and vault header before upload.
2. One IndexedDB transaction updates `records` and `outbox` after checking that the parent envelope is still current. Successive local edits form a chain, each with a fresh nonce.
3. The sync adapter sends each record's edits in order. A Firestore transaction compares the remote header and predecessor against the local candidate. If the stored envelope already matches the pending edit, sync acknowledges it, including on retry after a connection failure. If there is a conflict, IndexedDB preserves both versions. The user can accept the cloud version or encrypt the local version as the next revision.
4. Pulls order records by `updatedAt` and document ID. The cursor stores the timestamp's seconds and nanoseconds after the page is stored. Interruptions between storing the page and advancing the cursor cause a safe replay. The next pull starts at the previous timestamp inclusively and uses the timestamp and ID for pagination.

Sign out from the app header to lock the vault and return to the sign-in screen. The encrypted vault remains in that browser profile’s IndexedDB storage. To reopen it on another device, sign in with the same sync account, download the linked vault, and enter its master password.

## Local passkey unlock

Open the vault with its master password, select **Security**, and enable passkey unlock. This requires a WebAuthn platform authenticator with the PRF extension and user verification. The authenticator may use fingerprint, face recognition, or the device screen lock. The Firebase account and its invitation still control app access.

The WebAuthn PRF produces a 32-byte secret for a random per-enrollment input. The Rust worker verifies the master password and uses XChaCha20-Poly1305 to wrap the vault data key with that secret under a separate domain bound to the original vault header. Only the credential ID, public PRF input, and encrypted key wrapper are stored in the local IndexedDB profile. Firestore and backups omit this shortcut. No biometric data reaches HirzPass. Clearing site data removes the shortcut and the local vault copy. Keep the master password for recovery, and use an encrypted backup to keep a portable copy independent of browser storage.

## Windows desktop app

The Windows x64 installer uses Tauri and WebView2 to display the shared HirzPass interface bundled inside the app. The encrypted vault profiles, records, and pending sync changes are stored in a DPAPI-protected file under the current user's local application data directory. The shared sync adapter reconciles pending changes and conflicts. Windows Hello uses the native consent prompt on supported versions of Windows 11. HirzPass protects the local unlock key with current-user DPAPI and ties it to the local vault profile. Re-enroll from Security to replace an older Windows shortcut. You can always unlock with your master password.

The **Build HirzPass for Windows** workflow supplies `HirzPass-Setup-x64.exe` and its SHA-256 checksum. Close the legacy HirzPass app before importing its vault. The new app detects `%LOCALAPPDATA%\Hirz\vault.json` and asks for the master password. It verifies the old snapshot, imports the records, and keeps the original vault and recovery files. Re-enable Windows Hello after the import. Use the legacy app and its recovery key if you need to reset the old vault's password before importing.

Windows opens the invitation screen first and makes the vault available after Firebase Auth and Firestore confirm the account's access. Google sign-in opens the system browser and returns through a temporary loopback listener. Register a Google OAuth **Desktop app** client in the HirzPass project and authorize its client ID in Firebase Authentication's Google provider. Add the downloaded Desktop app JSON to the private repository's `HIRZ_WINDOWS_GOOGLE_CLIENT_JSON` Actions secret. The desktop client configuration is embedded in packaged Windows builds. Debug builds also accept the same JSON in the local process environment. Windows supports invited, verified email/password accounts while the desktop OAuth client is being configured.

## Android app

The release APK packages the same web interface and Rust WebAssembly core in Capacitor. The app stores encrypted vault data in its private WebView storage. Google sign-in uses Android Credential Manager, Firebase Authentication, and the project's existing Firestore invitation rules. The APK's signing certificate must match the fingerprints registered for `app.hirz.vault` in Firebase project `hirz-bd58e`.

The **Build HirzPass for Android** workflow supplies `HirzPass.apk` and its SHA-256 checksum. Keep using the same signing key to install an update over an existing release. Users of the legacy Android vault can export an encrypted backup before upgrading and import it in the shared interface.

Under **Security**, enable biometric unlock separately for each vault. Android protects the per-vault credential with its biometric prompt. If you enabled biometric unlock in the earlier Capacitor build, unlock with your master password, remove the earlier enrollment, and enable it again.

Cloud vault synchronization uses Firestore document reads and writes for encrypted headers and records. It does not use Firebase Cloud Storage. The app works within the Firestore quota of a Spark project.

## Encrypted backups

Rust exports `{version, header, records, nonce, tag}`. Each record contains `{id, envelope}`. Normal records retain their IDs and revisions in the export.

For automatic device backups, open **Security → Automatic device backup** and choose a folder. Browsers supporting the File System Access API create a dedicated backup subfolder with two rotating encrypted JSON snapshots. HirzPass refreshes the snapshot after vault changes while the vault is unlocked and folder access is authorized. The newest successful save time appears in Security. Stopping automatic backup leaves the files intact. After clearing site data, use **Import encrypted backup** and the original master password. Re-enable automatic backups after restoring. Files in the chosen folder survive clearing browser data, but have the durability of that disk and folder.

The backup manifest starts with the record count as a `u64`. Each record contributes its raw ID, `version`, `revision`, raw nonce, the `ciphertext` text length as a `u32`, and the ciphertext text bytes. Integers use big-endian encoding. XChaCha20-Poly1305 authenticates the SHA-256 digest with a fresh nonce and an empty plaintext. Import rejects invalid tags, duplicate IDs, and records that fail authentication.

Export snapshots the local vault store and includes a cloud conflict version as an additional encrypted record. `VaultSession.importBackup()` verifies the backup and master password before a local transaction creates a separate vault profile. Restored records start at revision 1 with fresh nonces. A restored profile can be linked to a sync account if the cloud header matches, and competing records enter the normal conflict flow.

## Run locally

The build uses Node.js 24, Python 3 for the preview server, and Rust through `rustup`. The `rust-toolchain.toml` file pins the Rust toolchain and WebAssembly target.

```bash
npm ci
cargo install wasm-bindgen-cli --version 0.2.130 --locked
./scripts/build-wasm.sh
npm run build
npm run dev
```

Open the address printed by the preview server. After the first successful load, the Service Worker caches the app shell and WebAssembly so the vault is available offline. Install HirzPass from the browser menu, or use **Add to Home Screen** in Safari on iOS. HTTPS or localhost is required for the Service Worker and clipboard API.

## Verification

Firestore tests use the Standard edition emulator and the demo project `demo-password-vault`. The emulators need Java 21. The end-to-end tests use Playwright and Chromium.

```bash
cargo test --workspace --release --locked
npm run test:wasm
npm run test:firestore
python3 -m pip install playwright==1.62.0
python3 -m playwright install chromium
npm run build
npm run build:emulator
npm run test:e2e
```

The browser suite covers live language switching, saved language preferences, right-to-left layout, the mobile viewport, reopening the vault offline, account management, backup restore, idle lock, and clipboard clearing with browser permission. It also exercises separate Firebase credentials, a second browser session, conflicting offline edits, and syncing the selected resolution to both sessions.

## Approve access after manual payment

Confirm payment outside HirzPass. Sign in with the verified owner Google account and choose the **Manage access** icon in the app header. Enter the customer's email and select **Approve email**. Send the customer the HirzPass link after approval. The customer signs in with Google or verifies the approved email address before signing in with a sync password and sets or enters a separate vault master password.

Before deploying these rules, use Firebase Console to copy the owner's UID from Authentication and set the string field `uid` in the Firestore document `accessAdmin/owner` to that value. Create the document if needed. This step requires trusted project administrator access. Application clients cannot create, modify, or delete this document. Confirm the binding before merging a change that deploys rules from `main`.

Firestore rules recognize the owner by this UID and require a verified Google sign-in. Only the owner can list invitations, approve an email, revoke access, or restore it. Earlier UID-based approvals remain available to verified sign-ins on the same Firebase account and can also be revoked from the panel. An explicit email invitation takes precedence over a legacy approval. Email invitations show pending until the approved account is checked online, then show the first recorded access time. Refresh the list to see changes. Earlier sign-in events are not backfilled.

Cloud rules check approval for every vault read and write. HirzPass remembers prior approval on an activated device for offline unlock. An offline device retains local access until it can check approval again.

## Firebase Hosting deployment

Create a web app in the target Firebase project and enable Firestore Standard, Firebase Hosting, and both Google and Email/Password providers under Authentication. The master password stays in the local encryption worker.

The workflow verifies pull requests. After successful tests, it deploys Hosting assets and Firestore rules from `main` when these GitHub repository variables are configured.

| Variable | Value |
| --- | --- |
| `FIREBASE_PROJECT_ID` | Target Firebase project ID |
| `FIREBASE_WEB_CONFIG` | Optional public Web SDK configuration override |
| `FIREBASE_WIF_PROVIDER` | Full Workload Identity Federation provider name, scoped to the repository and branch |
| `FIREBASE_DEPLOY_ACCOUNT` | Service account email authorized to deploy Hosting and Firestore rules |

The workflow uses short-lived GitHub OIDC credentials. The production build uses the public Web SDK configuration in `web/firebase.production.json`. Run `npm run build -- --production` to build it locally. Configure the service account through the identity provider and grant it deployment permissions in the target Firebase project.
. 
