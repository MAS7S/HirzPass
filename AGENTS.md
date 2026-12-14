# AGENTS.md — Multi-Model Governance & Escalation Protocol (HirzPass)

## 1. Core Ownership & Hard Security Boundaries
- **OpenAI Codex Family (Execution & Engineering):** Owns application code, features, bug fixes, tests, and documentation across `crates/` (Rust/WASM), `web/`, `android/`, `capacitor.config.json`, `src-tauri/`, and `desktop/`.
- **Google Antigravity / Gemini (Architecture, Security & Firebase):** Owns architectural planning, cryptographic and security reviews, Pull Request approvals, and all Firebase infrastructure (`firestore.rules`, `firebase.json`, `.github/workflows/firebase.yml`).
- **Claude Family (Optional Reserve — Currently Inactive):** Reserved for future secondary code audits and long-form documentation only when explicitly enabled by the repository owner.
- **Hard Lock Rule:** Codex models are strictly forbidden from modifying `firestore.rules`, `firebase.json`, `.github/workflows/firebase.yml`, or cryptographic primitives (Argon2id / XChaCha20-Poly1305) unless the user explicitly includes `[APPROVED-SECURITY]` in the prompt and the change is staged on a separate branch for Antigravity review.
- **Branch Discipline:** Do not push risky or multi-file changes directly to `main`. Use a feature branch and open a Pull Request so `.github/workflows/firebase.yml` (`verify`) runs before merge.

## 2. Tiered Model Routing Matrix (Quota Optimization)
Every session must respect its assigned tier to optimize subscription usage across model generations:

| Tier | Assigned Models & Effort | Allowed Scope |
| :--- | :--- | :--- |
| **Tier 0: Scout & Prep** | `GPT-5.6 Luna` → `GPT-6 Luna` (Low) | Repository scouting, reading files, updating `docs/HANDOFF.md`, Arabic/English copy, translations, docs, boilerplate, simple unit tests. |
| **Tier 1: Daily Builder** | `GPT-6 Sol` → `GPT-6.1 Sol` → `GPT-6.2 Sol` (Medium) | Everyday UI/web features (`web/`), CSS/UX adjustments, standard bug fixes, routine Capacitor/Tauri wiring. Start with `GPT-6 Sol` and step up only on quota limits or complexity. |
| **Tier 2: Visual Specialist** | `GPT-6.1 Terra` (Medium) | Exclusively UI/UX screenshot analysis, Android/Windows layout bugs, and visual verification. |
| **Tier 3: Heavy Surgeon** | `GPT-6 Astra` (Medium) → `GPT-6.2 Astra` (High) | Rust/WASM crypto core (`crates/`), Android Keystore/Biometrics/Autofill, Windows Hello/DPAPI, Tauri IPC hardening, complex sync bugs, release builds. Start with `GPT-6 Astra`; escalate to `GPT-6.2 Astra (High)` only for stubborn blockers. |
| **Tier 4: Architect & Firebase** | Antigravity (`Gemini 4 Hydrogen Medium` / `Gemini Pro`) | Architecture plans, PR reviews, GitHub Actions log audits, `firestore.rules`, and Firebase deployments via MCP. |

## 3. Shared Context & Two-Strike Escalation Rule
1. **Read First:** Always read `docs/HANDOFF.md` before scanning the repository to avoid wasting context and tokens.
2. **Two-Strike Stop:** If a model fails twice to resolve the same error or build failure, it must stop immediately rather than looping.
3. **Mandatory Handoff:** At the end of every task (or on a Two-Strike Stop), update `docs/HANDOFF.md` with no more than 20 concise lines covering: Active Goal, Changed Files, Exact Status/Error, and Recommended Next Model Tier.

## Local Workflow Rules
Work strictly inside this local repository.
Before finishing any task, run the project build command to verify there are no errors.
Do not commit or push if the build fails; fix the errors first.
Only after the build succeeds cleanly, run git status to review changes, then stage, commit with a clear message describing the task, and push to GitHub.
Never delete existing features or options unless explicitly requested.
