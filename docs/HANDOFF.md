# HirzPass handoff

- Active goal: Dependabot alert coverage for Android libraries, branch `android-dependency-submission`. Draft PR (touches the build workflow); self-reviewed unless another agent reviews it.
- Changed files: `.github/workflows/ci-release.yml`, this handoff.
- `android_dependency_graph` (PRs touching Android, and main): resolves the Gradle graph with a read-only token and stores it as an artifact. `submit_android_dependencies` (main only): holds `contents: write`, runs no project code, submits the graph.
- Neither job blocks deploy or release. Submission itself can only be verified on main after merge: check that the repository SBOM lists `pkg:maven` packages.
- Repository settings already changed by owner request: Dependabot alerts, secret scanning and push protection are on; automatic security update PRs stay off.
- Owner handles in Google Cloud: review of the Firebase client keys.
- Next, in order: protect `main` (settings), then design proposals for the P0 items in `docs/SecurityRoadmap.md`, reviewed before any code.
