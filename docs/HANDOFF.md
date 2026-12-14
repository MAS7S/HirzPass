# HirzPass — Handoff

- Active goal: implement the user's updated custom field and reminder designs using their own screenshots.
- Branch `feat/custom-fields-and-reminder-calendar` starts from `main` at `2fc114b`.
- Changed the shared editor for Text, Hidden text and Date, with naming, masking, renaming and deletion. The rename form retains the previous ability to change value visibility.
- Added the document reminder calendar and preserved the expiry lead-time choices. Calendar dates feed the existing in-app document reminders, including documents without expiry dates.
- Removed Favorite controls, badges and filtering from the UI. Legacy favorite data remains readable for backup and import compatibility.
- Changes are in `web/` and the browser and reminder tests. No native, crate, workflow or Firestore changes.
- Verified web and emulator builds, 42 WASM/feature checks, and browser coverage for custom fields, reminder persistence and 320/393/1280 px calendar layout.
- Next tier: Tier 1 for review and GitHub verification before merge.
