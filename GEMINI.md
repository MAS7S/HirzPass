# AGENTS.md & GEMINI.md — Permanent Governance, Architecture & Operating Rules (HirzPass)

Unified operational guide for **MAS7S/HirzPass**. Keep `AGENTS.md` and `GEMINI.md` identical and concise, and follow them alongside [`docs/HANDOFF.md`](./docs/HANDOFF.md).

## 1. Architecture & Core Technologies
HirzPass is a zero-knowledge, offline-first password and passkey vault built from a shared Rust cryptographic core and unified web frontend across three platforms:
- **Core Cryptography (`crates/`):** Rust workspace (`vault-core`, `vault-wasm`) compiled to WebAssembly (`web/wasm/`) via `wasm-pack` / `wasm-bindgen`, implementing Argon2id key derivation and XChaCha20-Poly1305 authenticated encryption inside a dedicated Web Worker (`web/src/crypto/worker.js`).
- **Web / PWA (`web/`, `scripts/build-web.mjs`):** Unified HTML/CSS/ESM frontend (`web/index.html`, `web/style.css`, `web/src/`) bundled with `esbuild` into `dist/`, with offline Service Worker (`web/sw.js`), IndexedDB storage (`web/src/storage/vault-store.js`), and File System Access API device backups (`web/src/storage/device-backup.js`).
- **Android (`android/`, `capacitor.config.json`):** Capacitor 8 shell (`app.hirz.vault`) with native Java/Kotlin bridges (`HirzDevicePlugin.java`, `HirzAutofillService.kt`, `SiteCredentialService.kt`, `HirzKeyboardService.kt`, Android Keystore biometrics, SAF device backup, and strict WebView CSP injection via `scripts/android-csp.mjs`).
- **Windows Desktop (`src-tauri/`, `desktop/`):** Tauri 2 desktop application integrating native storage and Windows Hello / DPAPI protection.
- **Cloud Sync & Hosting (`firebase.json`, `firestore.rules`):** Firebase Authentication, Cloud Firestore encrypted replica sync (project `hirz-bd58e`), and Firebase Hosting.

## 2. Role Parity, Ownership & Hard Security Boundaries
- **Role Parity & Flexibility:** Either **OpenAI Codex** or **Google Antigravity / Gemini** may act as **Executor** or **Reviewer** depending on user choice and available quota, with unified commitment to code style, quality standards, and clean handoff.
- **Default Domain Focus:**
  - **OpenAI Codex Family (Execution & Engineering):** Application code, features, bug fixes, tests, and docs across `crates/`, `web/`, `android/`, `capacitor.config.json`, `src-tauri/`, and `desktop/`.
  - **Google Antigravity / Gemini (Architecture, Security & Firebase):** Architectural planning, cryptographic and security reviews, PR approvals, and Firebase infrastructure (`firestore.rules`, `firebase.json`, `.github/workflows/firebase.yml`).
  - **Claude Family (Optional Reserve — Currently Inactive):** Reserved for secondary code audits and long-form documentation only when explicitly enabled by the repository owner.
- **Hard Lock & Immutability Rules:**
  - Codex models are strictly forbidden from modifying `firestore.rules`, `firebase.json`, `.github/workflows/firebase.yml`, or cryptographic primitives / vault format code (`crates/`, Argon2id / XChaCha20-Poly1305) unless explicitly requested by the repository owner with `[APPROVED-SECURITY]` on a separate feature branch with security review under Tier 4 (`Antigravity / Gemini`).
  - Keep all plaintext secrets strictly inside client memory / Web Worker boundaries; never log or persist unencrypted secrets to storage or cloud sync.
- **Antigravity Auto-Delegation:** When executing tasks via Antigravity, the coordinator automatically assesses task scope: simple, bounded tasks are executed directly to save tokens, while multi-layered tasks or those touching architecture, code, UI, security, or deployment are automatically delegated to the five saved agents only (`architect`, `core-engineer`, `ui-builder`, `security-auditor`, `release-manager`) by specialty—without creating temporary named subagents or waiting for manual splitting by the user.

## 3. Tiered Model Routing Matrix (Quota Optimization)
Every session must respect its assigned tier to optimize subscription usage across model generations:

| Tier | Assigned Models & Effort | Allowed Scope |
| :--- | :--- | :--- |
| **Tier 0: Scout & Prep** | `GPT-5.6 Luna` → `GPT-6 Luna` (Low) | Repository scouting, reading files, updating `docs/HANDOFF.md`, Arabic/English copy, translations, docs, boilerplate, simple unit tests. |
| **Tier 1: Daily Builder** | `GPT-6 Sol` → `GPT-6.1 Sol` → `GPT-6.2 Sol` (Medium) | Everyday UI/web features (`web/`), CSS/UX adjustments, standard bug fixes, routine Capacitor/Tauri wiring. Start with `GPT-6 Sol` and step up only on quota limits or complexity. |
| **Tier 2: Visual Specialist** | `GPT-6.1 Terra` (Medium) | Exclusively UI/UX screenshot analysis, Android/Windows layout bugs, and visual verification. |
| **Tier 3: Heavy Surgeon** | `GPT-6 Astra` (Medium) → `GPT-6.2 Astra` (High) | Rust/WASM crypto core (`crates/`), Android Keystore/Biometrics/Autofill, Windows Hello/DPAPI, Tauri IPC hardening, complex sync bugs, release builds. Start with `GPT-6 Astra`; escalate to `GPT-6.2 Astra (High)` only for stubborn blockers. |
| **Tier 4: Architect & Firebase** | Antigravity (`Gemini 4 Hydrogen Medium` / `Gemini Pro`) | Architecture plans, PR reviews, GitHub Actions log audits, `firestore.rules`, and Firebase deployments via MCP. |

## 4. Balanced Operating Workflow (Fast Track vs. Mandatory Consultation)
- **First-Time-Right Standard:** Before editing, inspect cross-platform coupling across Web, Android, Windows, and Rust (`crates/`) when relevant. Follow official specifications, handle edge cases, verify security headers (CSP, Referrer-Policy) and key/credential constraints remain intact, and pass local build + tests before merge.
- **Fast Track (Non-Sensitive Changes):** For UI, styling, copy/translations, and minor improvements, the active agent may implement, test, and merge directly into `main` without waiting for the other agent.
- **Mandatory Consultation (Sensitive / Risky / Multi-File Changes):** Do not push risky or multi-file changes directly to `main`. For changes touching cryptography (`crates/`), WebAuthn/passkeys, auth/login, Firebase rules/config, security headers, Android/Windows permissions, or build/deploy workflows, open a **draft PR** on a feature branch with a concise technical consultation summary for independent review by the other agent and CI `verify` checks (`.github/workflows/firebase.yml` / `.github/workflows/ci-release.yml`) before merge.
- **Solo Override:** If the user directs the active agent to finish a sensitive task solo (due to quota exhaustion or continuous work), run a strict self-security checklist review plus the full test suite, merge, and state explicitly in the PR description that the review was self-performed.
- **Large Architectural Features:** Write a concise design proposal in `CONSULTATION.md` at the repo root for review before coding, then delete `CONSULTATION.md` upon approval.

## 5. Token Optimization & Context Discipline
- **Read First:** Always read `docs/HANDOFF.md` before scanning the repository to avoid wasting context and tokens.
- **Targeted Inspection:** Use targeted searches and read only necessary line ranges. Ignore build outputs (`dist/`, `target/`, `build/`, `.gradle/`), dependencies (`node_modules/`), and lockfiles (`Cargo.lock`, `package-lock.json`) unless editing them.
- **Diff-First Review:** Reviewers inspect `git diff` and the consultation/PR summary first before opening full files.
- **Focused Verification:** During development, run only tests for the modified scope and keep terminal output to errors and summaries; run the full verification suite once before opening a PR.
- **Brevity:** Keep `AGENTS.md`, `GEMINI.md`, `CONSULTATION.md`, PR summaries, and replies concise without fluff.

## 6. Two-Strike Escalation, Local Rules & Cycle Closure
- **Two-Strike Stop:** If a model fails twice to resolve the same error or build failure, stop immediately rather than looping.
- **Mandatory Handoff:** At the end of every task (or on a Two-Strike Stop), update `docs/HANDOFF.md` (max 20 concise lines: Active Goal, Changed Files, Exact Status/Error, Recommended Next Model Tier) and include a concise resume summary in the PR description or commit messages so the other agent can continue immediately without re-reading the repo.
- **Mandatory Main Sync (Antigravity & Codex):** At the start of every new task—before creating any new branch or worktree—both Antigravity and Codex must run `git fetch origin` and update the local `main` branch via `git pull --ff-only origin main` (or update the main repository path via `git -C <main-repo-path> pull --ff-only origin main` when working inside a separate worktree) so work always starts from the latest approved version on GitHub. After any PR is successfully merged on GitHub, automatically run the same update on the local `main` branch and inform the user that the local repository folder is now up to date.
- **Local Workflow Rules:** Work strictly inside this local repository. Never delete existing features or options unless explicitly requested. Before finishing any task, run the project build command to verify zero errors (never commit or push if the build fails). Only after the build succeeds cleanly, run `git status` to review changes, then stage, commit with a clear message describing the task, and push to GitHub.
- **Authorship & Naming:** Commits use the repository owner's git author identity only. Never add `Co-Authored-By` trailers, AI attribution, or references to Claude/Codex/Gemini in commit messages, branch names, PR titles, PR descriptions, comments, or code. Name branches strictly after the feature or fix (e.g. `cargo-lock-cleanup`), never with an agent prefix such as `claude/`.
- **Self-Verification & Plain-Language Reporting:** Always handle technical verification yourself (CI checks, YAML/config validation, GitHub status, and post-merge checks) instead of asking the user to manually inspect code, logs, or GitHub tabs. After verifying everything is clean and synced, give the user a brief, plain-language summary, and only ask for input when a real decision or approval is genuinely needed.
- **GitHub Actions Pipelines:** `.github/workflows/firebase.yml` (`Verify and deploy HirzPass`: runs on `pull_request`, `push` to `main`, `workflow_dispatch`; executes TOTP, Rust/WASM, Firestore rules, Playwright E2E `verify`, and deploys `firestore:rules` + `hosting` on `main`), `.github/workflows/android.yml` (`Build HirzPass for Android`: `:app:testDebugUnitTest`, builds/signs/verifies `HirzPass.apk`, publishes to GitHub Releases), `.github/workflows/desktop.yml` (`Build HirzPass for Windows`: builds `HirzPass-Setup-x64.exe`), and `.github/workflows/ci-release.yml` (unified CI & release).
- **Cycle Closure:** After merging to `main`, the merging agent must automatically sync the local `main` branch (`git fetch origin` + `git pull --ff-only origin main`), inform the user that the local folder is up to date, and monitor GitHub Actions build and deployment workflows until they succeed.
- **Post-Task PR & Merge Handoff Rule (Antigravity & Codex):**
  - Never consider a code task finished while commits remain on an unmerged branch, including follow-up commits pushed after an earlier PR was merged.
  - After pushing a feature branch and opening or updating the Pull Request against `main`, wait for GitHub Actions CI checks to complete and report the status clearly to the user.
  - Explicitly ask the user inside the chat whether to merge the PR into `main` now; never merge silently without user confirmation, and never leave it for the user to hunt down manually on GitHub.
  - Once the user approves in chat, execute the merge directly (`gh pr merge --merge --delete-branch`), then immediately sync `C:\Users\Malek\projects\HirzPass` (`git checkout main` and `git pull --ff-only origin main`). If browser extension files changed, rebuild `dist-extension` from the updated `main` and sync it to `C:\Users\Malek\projects\HirzPass\dist-extension` so the local build always includes all merged features.
