# HirzPass — Handoff

- Goal: finish the five follow-up changes to the Android and web UI.
- Branch fix/android-system-bars-and-ui starts from merged PR #28 at 532a2c0.
- Edit Field Name displays the label and existing Hide value option. Renaming preserves the stored value.
- Words mode includes Comma in both locales. The Home header places Cloud sync immediately after Notifications.
- Android touch controls suppress the stale blue outline while keyboard focus keeps a visible indicator.
- Android supplies black behind the system insets and light system icons. Native styles disable the contrast scrims.
- Changed shared HTML, CSS, editor and focus behavior, localized separator labels, Android activity/theme, Capacitor config, and Chromium checks.
- Web build, focused Chromium flows, 52 Android tests and debug APK assembly passed. The physical Samsung system bars remain unverified.
- Next: Tier 4 review and hosted CI before publishing the signed release.
