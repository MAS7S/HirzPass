# HirzPass handoff

- Active goal — extension productivity on codex/extension-productivity from merged PR #58.
- Changed files — extension manifest, popup HTML/CSS, popup index and i18n, core storage, background commands/index, offscreen index, content detector/index/overlay and extension security tests.
- Default-on TOTP copy uses the offscreen clipboard and existing clear alarm. Targeted OTP fills filter matching accounts. Numeric-only guesses require direct targeting.
- Editable menus add contextMenus only. The shortcut and menu reuse existing unlock and picker flows. Review frame routing, field selection and clipboard lifecycle.
- Web and production extension builds passed. Local suites passed (extension 31, features 26, TOTP 3, WASM/auth 20, full WASM 50 including overlapping tests).
- All 18 files matched the main checkout bundle. DOM, clipboard and biometrics used mocks. Live Chrome and physical Windows Hello remain unverified.
- Next tier — Tier 4 independent review and CI. Obtain owner confirmation before merge, then sync main, rebuild the extension and monitor deployment.
