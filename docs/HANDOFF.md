# HirzPass handoff

- Active goal — browser passkeys and bilingual settings on codex/extension-passkeys-settings.
- Changed files — extension manifest, popup, prompt, content scripts, background, core storage and crypto adapters, npm manifests, extension build, security tests and CI verify.
- Design approved. Top-level operations bind to Chrome metadata, a private channel and a one-use extension frame. Only the worker accesses keys.
- Shared WASM keeps the unified AAGUID and zero counter. Fresh verification uses native Windows Hello or the master password. No protected files changed.
- Local production builds passed. All 88 tests passed including 23 extension tests. Chromium exercised localhost create/get, scope, cancel and mocked popup controls.
- Host and remote transport were simulated. Web/Windows worker detail and Android snapshot were exercised. Native device checks remain outstanding.
- All 18 production bundle files matched the main checkout. Draft PR requires CI and independent review before merge.
- Next tier — Tier 4 security and CI review, Tier 3 for native device validation.
