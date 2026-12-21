# HirzPass handoff

- Active goal: focused refinement pass for HirzPass browser extension (popup + full-page view) on branch `extension-refinement-pass`.
- Non-password items (`note`, `card`, `contact`, `document`) now load in `vault.html` via `otherItems` from `hirz:listItems` (preserving `items` strictly for active passwords). Added category-specific empty states and Trash/Restore/Remove-from-folder RPCs (`hirz:trashItem`, `hirz:restoreItem`, `folderId` support in `hirz:saveItem`).
- Fixed missing EN/AR i18n keys (`settings.disable`, `settings.enable`, `settings.biometricOn`, `settings.biometricOff`, `health.fair`, `health.good`, empty states, row actions, `editor.folderLabel`, `bottom.upToDate`) and `move.done` interpolation.
- Added offline-safe encrypted vault avatar loading (`hirz:getAvatar`, `openAvatarPhoto`) with strict `img-src 'self' data: blob:` CSP in `extension/manifest.json` and data-URL regex guards in both popup and full-page views.
- Polished popup `#panel-editor` (back-arrow header, inline letter-icon tile on Title, folder selector, Move to Trash button), `#panel-account` (bottom-pinned Lock/Log out), and grouped `#menu-row` / `#row-menu` actions; fixed `vault/index.js` `hirz:unlockVault` field name (`masterPassword`).
- Status: `npm run build:extension` passed, `tests/extension-security.test.mjs` 64/64 passed, security audit PASS. Android Capacitor files in main repo untouched. Ready for PR checks and user merge approval.
