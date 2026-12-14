# HirzPass — Handoff

- Goal: complete the queued vault editor, collection, Home notification, and Password Generator updates.
- Branch feat/vault-menus-generator is based on main 5087d6a.
- Shared custom fields remain unfocused after creation. The field menu has Edit Field Name and Delete. The edit dialog preserves value editing.
- Card expiry caps manual entry at MM/YY. Contact Info menus now copy the full name.
- Home and collection menus support selection, title and last-used sorting, and sync. Trash retains Empty Trash. Folders show item counts and Rename/Delete.
- Notifications show the existing document reminders. The generator has Characters/Words, retained options, and a separate History screen.
- Generator history is encrypted with the vault worker and stored on this device. It retains the most recent 200 entries for 90 days.
- Changed web markup, styles, application modules, localized strings, icons, and focused regression tests.
- Verified web builds, 44 web/WASM tests, TOTP/CSP, changed flows in Chromium, and 52 Android unit tests with debug APK assembly.
- Local Firebase Google-popup test was blocked by access to apis.google.com. The device-backup restore passed on a focused rerun.
- Next: Tier 4 review and hosted CI verification before the signed unified release.
