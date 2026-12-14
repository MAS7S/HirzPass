# HirzPass — Handoff

- Active goal: apply the supplied card, password, document and contact editor designs and verify the previous release.
- Base 48c5fa5 on branch feat/refine-vault-editors includes PR #26. Its unified release v0.2.11 passed for web, Android and Windows.
- Shared web editor now uses dark floating labels, reordered sections, type-specific title artwork and the existing attachments, custom fields, and reminder components.
- Document numbers, issuer, dates, type and expiry lead time remain available in the Document details disclosure below Note. Generator options, Android Add app and the previous custom-fields/reminder functionality remain available.
- Card editor shows automatic expiry formatting, individual reveal controls and inline card validation. The standalone Verify card number button is removed as requested.
- Android-only NFC uses a foreground reader scoped to the card editor. It fills number and expiry only, links disabled NFC to device settings, and retains manual entry.
- Local verification passed: 42 web/WASM checks, Chromium editor and simulated NFC flows, 52 Android unit tests and Android debug APK assembly. No physical NFC card or handset was available.
- Custom fields now return focus to Add Field after saving the name. The new input stays read-only. Edit Value in the three-dot menu enables editing until focus leaves the field.
- Changed web, Android manifest/device bridge/reader, and regression tests. No crates, Firestore rules or release workflow changes.
- Next: Tier 4 review before merge, then verify the signed unified release. Use a supported physical card and handset to confirm NFC interoperability.
