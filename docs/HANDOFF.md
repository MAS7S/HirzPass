# HirzPass handoff

- Active goal: automated dependency auditing in CI, branch `ci/dependency-audit` (from main 223ccbc). Draft PR for review (Tier 4, touches workflows).
- Changed files: `.github/workflows/ci-release.yml`, `.github/dependabot.yml`, `deny.toml`, `docs/SecurityRoadmap.md`, this handoff.
- New `audit` job (ubuntu): `npm audit --omit=dev --audit-level=high` (blocking), `npm audit --audit-level=high` (report only, continue-on-error), and SHA-pinned `EmbarkStudios/cargo-deny-action` v2.1.5 with `check advisories sources`.
- `deploy_web` and `release` now `needs` `audit`. The job runs on PRs too, so a failing advisory blocks merge once required.
- `deny.toml`: advisories (unmaintained=workspace, yanked=deny) and sources only. No license or ban checks.
- Dependabot: weekly npm, cargo, gradle (/android) and github-actions, minor/patch grouped for npm and cargo.
- Verified locally: YAML parses, `needs` resolve, `npm audit --omit=dev` finds 0 vulnerabilities.
- Known: full `npm audit` reports 1 high (tar via firebase-tools, dev tooling only) and 13 moderate; reported, not blocking.
- Not verified: cargo-deny (no Rust on this machine). The first CI run may surface advisories or yanked crates needing `ignore` entries in `deny.toml`.
- Status: ready for review. Next tier: Tier 4 review; then check the first `audit` run and the Dependabot PRs it opens.
