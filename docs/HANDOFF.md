# HirzPass handoff

- Active goal: Restore paired username/email + password autofill in the browser extension on branch `fix-extension-autofill-pair`.
- Root cause: `relatedInputs()` in `extension/src/content/detector.js` (introduced with exact-scope validation in 2f17613) required related inputs to share the same immediate parent when no `<form>` exists, so email and password in sibling wrappers filled only the clicked field. Inline icon and popup fills share this path.
- Fix: without a form, climb to the nearest ancestor (max 6 levels, stopping at body, shadow root, dialog/section/role=form) that holds the complementary login field; forms, section-* groups, shadow roots and the native value setter + input/change events are unchanged. Ambiguous matches still fall back to single-field.
- Changed files: `extension/src/content/detector.js`, `tests/extension-security.test.mjs` (two regression tests: sibling-wrapper pairing from email, password and popup; multi-step and ambiguous pages stay single-field).
- Status: `npm run build:extension` and `node --test tests/extension-security.test.mjs` pass (66/66). Ready for PR checks and user merge approval.
- Next tier: Tier 1 for follow-ups.
