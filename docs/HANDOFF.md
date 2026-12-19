# HirzPass handoff

- Active goal: clean Cargo.lock and make cargo-deny blocking again, branch `claude/cargo-lock-cleanup` (from main 96849f7). Draft PR, Tier 4 review needed (workflow + dependency policy touching crypto crates' audit).
- Changed files: `Cargo.lock`, `deny.toml`, `.github/workflows/ci-release.yml`, `docs/SecurityRoadmap.md`, this handoff.
- Cargo.lock: selective `cargo update -p` only: serde_json 1.0.154 -> 1.0.157, serde/serde_core/serde_derive 1.0.229 -> 1.0.230, pin-project-lite 0.2.18 -> 0.2.19, owned_ttf_parser 0.25.1 -> 0.25.3 (needs ab_glyph 0.2.32 -> 0.2.33). sha2 0.11.2 (yanked, flagged by CI) -> 0.11.3, patch release with identical dependencies; sha2 0.10.9 untouched. No other RustCrypto crate changed.
- `deny.toml` ignores (documented, with exit conditions): RUSTSEC-2026-0387 (crypto-bigint 0.5.5 via p256 0.13 -> elliptic-curve 0.13; fix needs p256 0.14) and RUSTSEC-2026-0620 (curve25519-dalek 4.1.3 AVX-512 backend is nightly-only; we build on stable 1.100.1, no target-cpu=native).
- `continue-on-error` removed from the cargo-deny step: it now blocks `deploy_web` and `release` via `audit`.
- Rust 1.100.1 was installed locally (rustup) only to run `cargo update`; no local build/test. CI must verify Rust tests, WASM build and cargo-deny.
- Status: ready for review. If CI cargo-deny still fails, read its output first; do not force RustCrypto versions.
- Next (Tier 4, [APPROVED-SECURITY], separate PR): upgrade p256 0.14 / ed25519-dalek and drop both ignores. Also review build-tooling npm alerts (tar via firebase-tools).
