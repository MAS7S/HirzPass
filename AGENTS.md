# Agent Roles & Responsibilities

This repository (`MAS7S/HirzPass`) uses a strict separation of duties between coding agents and architectural/infrastructure agents.

## 1. OpenAI Codex (Implementation & Code Delivery)
- **Exclusive Ownership:**
  - Technical planning and implementation design.
  - Writing and refactoring application code.
  - Modifying application files across **Rust/WASM** (`crates/`), **Web** (`web/`), **Capacitor / Android** (`android/`, `capacitor.config.json`), and **Tauri / Desktop** (`src-tauri/`, `desktop/`), as well as tests and build scripts.
  - Committing and pushing code changes to GitHub.
- **Restricted Areas (Requires Prior Review):**
  - **MUST NOT** modify `firestore.rules` or sensitive Firebase configuration files (`firebase.json`, `.github/workflows/firebase.yml`, project/auth/hosting settings) without explicit prior review and approval.

## 2. Gemini / Antigravity (Architecture, Security & Firebase Operations)
- **Primary Responsibilities:**
  - Architectural and security reviews (including cryptography boundaries, CSP headers, and access control).
  - Managing, inspecting, auditing, and deploying Firebase configurations, Hosting settings, and Firestore security rules (`firestore.rules`, `firebase.json`, project `hirz-bd58e`).
  - Reviewing Pull Requests (PRs), especially any changes touching security-sensitive paths, CI/CD workflows, or Firebase integration.
