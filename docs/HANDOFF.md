# HirzPass handoff

- Active goal: Android build upgrade, PR 1 of 2, branch `android-gradle-upgrade`. Draft PR (touches build workflow). Self-reviewed unless another agent reviews it.
- Changed files: `android/gradle/wrapper/gradle-wrapper.properties` (Gradle 9.6.0), `android/build.gradle` (AGP 9.5.3, `layout.buildDirectory`), `android/variables.gradle` (compileSdk 37; targetSdk stays 36), `android/gradle.properties` (AGP 9 opt-outs `android.builtInKotlin=false`, `android.newDsl=false`), `.github/workflows/ci-release.yml` (Gradle 9.6.0 in both Android jobs).
- Why: unblocks Kotlin Gradle plugin 2.5 and okhttp 5.5 (needs compileSdk 37 and a newer AGP).
- No local JDK: CI (Android debug + unit tests, signed release build) is the compiler.
- Next (PR 2, only after PR 1 is merged and main is synced): update the pinned Robolectric SDK jars in `android/app/build.gradle` and remove the Robolectric, okhttp and Kotlin holds from `.github/dependabot.yml`. Keep the eframe hold and the getrandom exclusion.
- Two-strike rule: stop if the same build error survives two fixes.
