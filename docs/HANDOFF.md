# HirzPass handoff

- Active goal — inline signup and password-change generator on codex/inline-password-generator from merged PR #57.
- Changed files — extension background index, content index, detector, overlay, generator, save-detector, popup i18n, extension security tests and this handoff.
- The closed shadow dropdown calls the popup WASM generator. Content generation does not extend the vault session.
- Explicit use fills same-form new and confirmation fields with native events. Capture prioritizes the new password. Locked submissions retain the existing discard policy.
- Web and production extension builds passed. All 88 local tests passed including 29 extension tests. All 18 bundle files matched the main checkout.
- DOM and biometric tests use mocks. Live site behavior and physical Windows Hello were not tested.
- Next tier — Tier 4 independent review and CI. Ask the owner before merge, then sync main and rebuild the extension.
