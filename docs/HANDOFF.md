# HirzPass handoff

- Active goal: browser extension popup redesign, Phase 1 (popup only). Branch `extension-popup-redesign`. Phase 2 = full-page Vault + Settings tab.
- Popup now: header view switcher (Vault / Trash / Folders), Lock, Notifications, Tools (generator with Characters/Words), Account (email, Lock app, Log out); search + sort (Last used / Name / Last modified / Favorites); rows with hover autofill-or-open and a ⋯ menu (copy username/password/code/note, Move, Edit); in-popup Item Detail (reveal/copy, TOTP, health, websites, notes, folder); bottom bar Settings, Add menu (Password, Folder in-popup; Note/Card/Contact/Document open the web app), Full screen (opens `popup.html?view=tab`).
- Background additions (popup-only, blocked for content scripts): `listItems` also returns `folders` + `trash`; `getItemHealth`, `moveItem`, `createFolder`; `notes` added to `ALLOWED_SECRET_FIELDS`; summaries gain `folderId` + `hasNotes` (no plaintext notes).
- "Last used" ordering = opaque record ids + timestamps in `chrome.storage.local` (`hirz:popupLastUsed`), cleared on sign-out.
- Changed files: `extension/popup.html`, `extension/popup.css`, `extension/src/popup/{index,i18n,rpc,passphrase}.js`, `extension/src/background/index.js`, `extension/src/core/crypto.js`, `tests/extension-security.test.mjs`, this handoff.
- Status: `npm run build:extension`, `npm run build`, extension tests (64/64) and TOTP tests pass locally; popup checked in a mocked preview (light/dark, EN/AR). Review self-performed.
- Next: green CI, user approval, merge, sync main, rebuild `dist-extension`. Phase 2: full-page view, then point Full screen and Settings at it. Recommended tier: Tier 1.
