# HirzPass handoff

- Active goal: upgrade p256 0.13 -> 0.14 and ed25519-dalek 2.2 -> 3.0, branch `crypto-deps-upgrade` (from main b5486fc). Draft PR, Tier 4, [APPROVED-SECURITY] given by the owner; the review is self-performed unless another agent reviews it.
- Changed files: `crates/vault-core/Cargo.toml`, `crates/hirz-desktop/Cargo.toml`, `Cargo.lock`, `crates/vault-core/src/webauthn.rs` (known-answer tests), `deny.toml`, `docs/SecurityRoadmap.md`, this handoff.
- Why: removes crypto-bigint 0.5.5 (RUSTSEC-2026-0387) and moves curve25519-dalek to 5.1.0 (RUSTSEC-2026-0620 patched), so both cargo-deny ignores are gone and `ignore = []`.
- Lock effect: also drops sha2 0.10.9, digest 0.10, signature 2, rand_core 0.6, generic-array; the tree is on the same RustCrypto generation as rsa 0.10 and argon2 0.6.
- New tests: RFC 6979 A.2.5 P-256 key (public point and signature verify) and RFC 8032 test 1 (public key and exact signature) prove stored secrets keep working.
- No local compile: the machine has no MSVC linker, so CI (Rust tests, WASM build, cargo-deny, Windows, Android) is the compiler. Fix API changes in ecdsa 0.17 / signature 3 / rand_core 0.10 as CI reports them.
- Two-strike rule: if the same compile error survives two fixes, stop and report.
- Next: after CI is green and review, merge; then optionally drop the getrandom exclusion in `.github/dependabot.yml` only if the owner agrees.
