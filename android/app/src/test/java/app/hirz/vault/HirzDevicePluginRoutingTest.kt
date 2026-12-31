package app.hirz.vault

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.Settings
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
class HirzDevicePluginRoutingTest {
    @Test
    @Config(sdk = [34])
    fun autofillCandidatesPrioritizePickerWhenDisabledAndDefaultAppsWhenManaging() {
        val enable = AutofillSettingsRouter.candidates("app.hirz.vault", 34, false)
        assertEquals(Settings.ACTION_REQUEST_SET_AUTOFILL_SERVICE, enable[0].intent.action)
        assertEquals("package:app.hirz.vault", enable[0].intent.dataString)
        assertEquals("autofill", enable[0].route)
        assertEquals(
            listOf("autofill", "autofill", "defaultApps", "privacy", "settings"),
            enable.map { it.route }
        )

        val manage = AutofillSettingsRouter.candidates("app.hirz.vault", 34, true)
        assertEquals(AutofillSettingsRouter.ACTION_AUTOFILL_SETTINGS, manage[0].intent.action)
        assertEquals(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS, manage[1].intent.action)
        assertEquals(Settings.ACTION_PRIVACY_SETTINGS, manage[2].intent.action)
        assertEquals(Settings.ACTION_SETTINGS, manage[3].intent.action)
    }

    @Test
    @Config(sdk = [27])
    fun manageAutofillFallsBackToDefaultAppsInsteadOfGenericSettings() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val context = RuntimeEnvironment.getApplication()
        val shadowPm = shadowOf(context.packageManager)

        val defaultApps = ComponentName("com.android.settings", "com.android.settings.DefaultAppsActivity")
        shadowPm.addActivityIfNotPresent(defaultApps)
        shadowPm.addIntentFilterForActivity(
            defaultApps,
            IntentFilter(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS).apply {
                addCategory(Intent.CATEGORY_DEFAULT)
            }
        )

        val settings = ComponentName("com.android.settings", "com.android.settings.Settings")
        shadowPm.addActivityIfNotPresent(settings)
        shadowPm.addIntentFilterForActivity(
            settings,
            IntentFilter(Settings.ACTION_SETTINGS).apply {
                addCategory(Intent.CATEGORY_DEFAULT)
            }
        )

        val route = AutofillSettingsRouter.open(activity, context, true)
        assertEquals("defaultApps", route)
        val launched = shadowOf(activity).nextStartedActivity
        assertNotNull(launched)
        assertEquals(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS, launched.action)
    }

    @Test
    @Config(sdk = [27])
    fun enableAutofillLaunchesSetServiceIntentWithPackageUri() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val context = RuntimeEnvironment.getApplication()
        val shadowPm = shadowOf(context.packageManager)

        val picker = ComponentName("com.android.settings", "com.android.settings.AutofillPicker")
        shadowPm.addActivityIfNotPresent(picker)
        shadowPm.addIntentFilterForActivity(
            picker,
            IntentFilter(Settings.ACTION_REQUEST_SET_AUTOFILL_SERVICE).apply {
                addCategory(Intent.CATEGORY_DEFAULT)
                addDataScheme("package")
            }
        )

        val route = AutofillSettingsRouter.open(activity, context, false)
        assertEquals("autofill", route)
        val launched = shadowOf(activity).nextStartedActivity
        assertNotNull(launched)
        assertEquals(Settings.ACTION_REQUEST_SET_AUTOFILL_SERVICE, launched.action)
        assertEquals("package:${context.packageName}", launched.dataString)
    }

    @Test
    @Config(sdk = [34])
    fun loginDetectionOpensInstalledAppsOnSamsungAndTheGeneralPageElsewhere() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        assertEquals(
            listOf(LoginDetectionSettings.SAMSUNG_INSTALLED_APPS, Settings.ACTION_ACCESSIBILITY_SETTINGS),
            LoginDetectionSettings.candidates(activity, "samsung").map { it.action },
        )
        assertTrue(LoginDetectionSettings.open(activity, "Google"))
        val launched = shadowOf(activity).nextStartedActivity
        assertEquals(Settings.ACTION_ACCESSIBILITY_SETTINGS, launched.action)
        val service = ComponentName(activity, LoginFocusService::class.java).flattenToString()
        assertEquals(service, launched.getStringExtra(":settings:fragment_args_key"))

        // A Samsung phone without that page falls back to the general one.
        shadowOf(RuntimeEnvironment.getApplication()).checkActivities(true)
        val shadowPm = shadowOf(activity.packageManager)
        val general = ComponentName("com.android.settings", "com.android.settings.Accessibility")
        shadowPm.addActivityIfNotPresent(general)
        shadowPm.addIntentFilterForActivity(general, IntentFilter(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
            addCategory(Intent.CATEGORY_DEFAULT)
        })
        assertTrue(LoginDetectionSettings.open(activity, "samsung"))
        assertEquals(Settings.ACTION_ACCESSIBILITY_SETTINGS, shadowOf(activity).nextStartedActivity.action)
    }

    @Test
    @Config(sdk = [34])
    fun loginDetectionStateMatchesTheWholeServiceName() {
        val context = RuntimeEnvironment.getApplication()
        val own = ComponentName(context, LoginFocusService::class.java).flattenToString()
        fun state(value: String?) = Settings.Secure.putString(
            context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, value
        ).let { LoginDetectionSettings.enabled(context) }
        assertFalse(state(null))
        assertFalse(state("other.app/.Service"))
        assertFalse(state(own + "Other"))
        assertTrue(state("other.app/.Service:$own"))
    }

    @Test
    @Config(sdk = [34])
    fun loginDetectionSwitchNeedsThePermissionAndKeepsOtherServices() {
        val context = RuntimeEnvironment.getApplication()
        val own = ComponentName(context, LoginFocusService::class.java).flattenToString()
        val key = Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        fun saved() = Settings.Secure.getString(context.contentResolver, key)
        fun turnOn(): Boolean? {
            var result: Boolean? = null
            LoginDetectionSettings.set(context, true) { result = it }
            shadowOf(Looper.getMainLooper()).idleFor(5, TimeUnit.SECONDS)
            return result
        }
        Settings.Secure.putString(context.contentResolver, key, "other.app/.Service")
        assertEquals(false, turnOn())
        assertEquals("other.app/.Service", saved())

        // With the permission but a device that does not start the service, the setting is put back.
        shadowOf(context).grantPermissions("android.permission.WRITE_SECURE_SETTINGS")
        assertEquals(false, turnOn())
        assertEquals("other.app/.Service", saved())

        // HirzPass does not need to change the keyboard for it.
        KeyboardSwitch.setAutomatic(context, false)
        val service = Robolectric.buildService(LoginFocusService::class.java).create()
        LoginFocusService::class.java.getDeclaredMethod("onServiceConnected").apply { isAccessible = true }.invoke(service.get())
        assertEquals(true, turnOn())
        assertEquals("other.app/.Service:$own", saved())
        assertEquals(true, turnOn())
        assertEquals("other.app/.Service:$own", saved())
        for (automatic in listOf(true, false)) {
            KeyboardSwitch.setAutomatic(context, automatic)
            assertTrue(LoginDetectionSettings.enabled(context) && LoginDetectionSettings.running())
            assertFalse(shadowOf(service.get()).isStoppedBySelf)
        }
        service.destroy()
    }

    /** Android starts a service that it stopped only after the setting was off for a moment. */
    @Test
    @Config(sdk = [34])
    fun loginDetectionThatAndroidStoppedStartsAgain() {
        val context = RuntimeEnvironment.getApplication()
        val own = ComponentName(context, LoginFocusService::class.java).flattenToString()
        val key = Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        fun saved() = Settings.Secure.getString(context.contentResolver, key)
        shadowOf(context).grantPermissions("android.permission.WRITE_SECURE_SETTINGS")
        Settings.Secure.putString(context.contentResolver, key, "other.app/.Service:$own")
        assertTrue(LoginDetectionSettings.stopped(context))

        LoginDetectionSettings.resume(context)
        assertEquals("other.app/.Service", saved())
        shadowOf(Looper.getMainLooper()).idleFor(600, TimeUnit.MILLISECONDS)
        assertEquals("other.app/.Service:$own", saved())
        val service = Robolectric.buildService(LoginFocusService::class.java).create()
        LoginFocusService::class.java.getDeclaredMethod("onServiceConnected").apply { isAccessible = true }.invoke(service.get())
        shadowOf(Looper.getMainLooper()).idleFor(5, TimeUnit.SECONDS)
        assertFalse(LoginDetectionSettings.stopped(context))
        assertNull(shadowOf(context).nextStartedActivity)
        service.destroy()
    }

    /** A second tap changes nothing. Where Android refuses, the setting stays on, so that HirzPass still says what happened. */
    @Test
    @Config(sdk = [34])
    fun loginDetectionThatDoesNotStartAgainOpensThePageOnce() {
        val context = RuntimeEnvironment.getApplication()
        val own = ComponentName(context, LoginFocusService::class.java).flattenToString()
        val key = Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        shadowOf(context).grantPermissions("android.permission.WRITE_SECURE_SETTINGS")
        Settings.Secure.putString(context.contentResolver, key, "other.app/.Service:$own")
        LoginDetectionSettings.resume(context)
        LoginDetectionSettings.resume(context)
        assertNull(shadowOf(context).nextStartedActivity)
        shadowOf(Looper.getMainLooper()).idleFor(700, TimeUnit.MILLISECONDS)
        LoginDetectionSettings.resume(context)
        assertNull(shadowOf(context).nextStartedActivity)
        shadowOf(Looper.getMainLooper()).idleFor(5, TimeUnit.SECONDS)
        assertEquals(Settings.ACTION_ACCESSIBILITY_SETTINGS, shadowOf(context).nextStartedActivity.action)
        assertNull(shadowOf(context).nextStartedActivity)
        assertEquals("other.app/.Service:$own", Settings.Secure.getString(context.contentResolver, key))
        assertTrue(LoginDetectionSettings.stopped(context))
    }

    @Test
    @Config(sdk = [34])
    fun theKeyboardMessageOpensThePageThatCanTurnTheDetectionOn() {
        val context = RuntimeEnvironment.getApplication()
        LoginDetectionSettings.resume(context)
        assertEquals(Settings.ACTION_ACCESSIBILITY_SETTINGS, shadowOf(context).nextStartedActivity.action)
        KeyboardSwitch.setAutomatic(context, false)
        ComponentExposure.setComponentEnabled(context, LoginFocusService::class.java, false) // As an older version left it.
        LoginDetectionSettings.resume(context)
        assertEquals(Settings.ACTION_ACCESSIBILITY_SETTINGS, shadowOf(context).nextStartedActivity.action)
        assertTrue(ComponentExposure.isEnabled(context, LoginFocusService::class.java))
    }

    @Test
    @Config(sdk = [34])
    fun backupTreeIntentRequestsPersistableReadWriteAndInitialUri() {
        val initial = Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ADocuments")
        val intent = HirzDevicePlugin.buildBackupTreeIntent(initial)
        assertEquals(Intent.ACTION_OPEN_DOCUMENT_TREE, intent.action)
        val expectedFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION or
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        assertEquals(expectedFlags, intent.flags and expectedFlags)
        assertNotNull(intent.getParcelableExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri::class.java))
        assertNull(HirzDevicePlugin.parseContentUri("file:///sdcard/Download"))
        assertNotNull(HirzDevicePlugin.parseContentUri(initial.toString()))
    }
}
