# HirzPass handoff

- Active goal: Android build upgrade, PR 2 of 2, branch `android-robolectric-sdk-update` (PR 1 #107 is merged; the signed Android build on main passed).
- Changed files: `android/app/build.gradle` (Robolectric 4.15.1 -> 4.18.1; SDK 35 jar pin -> `15-robolectric-14663667-2-i7`; the 8.1.0 and 14 pins are unchanged in 4.18.1), `.github/dependabot.yml` (removed the okhttp, Kotlin Gradle plugin and Robolectric holds), this handoff.
- Kept on purpose: the eframe hold and the getrandom exclusion (manual review).
- Status: CI (`android_check` unit tests) is the verifier; no local JDK.
- Next: after merge, dependabot may open Kotlin 2.5 and okhttp 5.5 updates; each needs its own green CI. eframe migration is a separate later PR.
