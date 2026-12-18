# HirzPass handoff

- Active goal — preserve extension sync conflicts and coalesce offline edits on codex/extension-sync-conflicts from main 19a88b5.
- Changed files — extension background index, core storage, popup index and i18n, content index and overlay, extension security tests and this handoff.
- Keep encrypted local edits queued with the remote conflict until exact acknowledgement. Preserve partial batch results. Show conflicts in the popup and inline save flow.
- Seal at confirmed parent revision + 1 or 1 for pending creations. Repair older gaps when unlocked and persist before retry.
- Production extension and web builds passed. All 43 extension tests passed, including 11 new sync cases for passwords and passkeys with real WASM and simulated Firestore. Popup localization used a mock DOM.
- No rules, Rust or vault format changes. Manual conflict resolution and sign-out behavior remain outside scope.
- Next tier — Tier 4 review and CI. Owner requested stopping after opening the draft PR without monitoring or merging.
