# HirzPass handoff

- Active goal: automated dependency auditing in CI, branch `ci/dependency-audit` (from main 223ccbc). Draft PR for review (Tier 4, touches workflows).
- Changed files: `.github/workflows/ci-release.yml`, `.github/dependabot.yml`, `deny.toml`, `docs/SecurityRoadmap.md`, this handoff.
- New `audit` job (ubuntu): `npm audit --omit=dev --audit-level=high` (blocking), `npm audit --audit-level=high` (report only, continue-on-error), and SHA-pinned `EmbarkStudios/cargo-deny-action` v2.1.5 with `check advisories sources`.
- `deploy_web` and `release` now `needs` `audit`. The job runs on PRs too, so a failing advisory blocks merge once required.
- `deny.toml`: advisories (unmaintained=workspace, yanked=deny) and sources only. No license or ban checks.
- Dependabot: weekly npm, cargo, gradle (/android) and github-actions, minor/patch grouped for npm and cargo.
- Verified locally: YAML parses, `needs` resolve, `npm audit --omit=dev` finds 0 vulnerabilities.
- Known: full `npm audit` reports 1 high (tar via firebase-tools, dev tooling only) and 13 moderate; reported, not blocking.
- cargo-deny is report-only (`continue-on-error`): the first run found real Cargo.lock issues (serde_json RUSTSEC-2026-0649/0650/0659, yanked serde/serde_core/serde_derive/sha2/pin-project-lite/owned_ttf_parser, crypto-bigint 0.5.5 RUSTSEC-2026-0387, curve25519-dalek RUSTSEC-2026-0620 likely n/a on stable). Cargo.lock untouched here.
- Status: ready for review. Next: follow-up PR (Tier 3, needs [APPROVED-SECURITY] for crypto deps) to update Cargo.lock, then remove `continue-on-error`.
