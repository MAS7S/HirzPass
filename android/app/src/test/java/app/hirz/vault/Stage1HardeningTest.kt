package app.hirz.vault

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Looper
import android.os.SystemClock
import android.security.keystore.UserNotAuthenticatedException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.security.KeyPairGenerator

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Stage1HardeningTest {

    @Suppress("DEPRECATION")
    @Test
    fun h1ManifestDefaultsKeepAutofillBindableWhileDisablingOptionalExposure() {
        val context = RuntimeEnvironment.getApplication()
        val pm = context.packageManager
        val shizuku = pm.getProviderInfo(
            ComponentName(context, rikka.shizuku.ShizukuProvider::class.java),
            PackageManager.MATCH_DISABLED_COMPONENTS,
        )
        assertFalse(shizuku.enabled)
        assertTrue(shizuku.exported)

        val tile = pm.getServiceInfo(
            ComponentName(context, HirzQuickFillTile::class.java),
            PackageManager.MATCH_DISABLED_COMPONENTS,
        )
        assertFalse(tile.enabled)
        assertTrue(tile.exported)

        val autofill = pm.getServiceInfo(ComponentName(context, HirzAutofillService::class.java), 0)
        assertTrue(autofill.enabled)
        assertTrue(autofill.exported)
        assertEquals("android.permission.BIND_AUTOFILL_SERVICE", autofill.permission)

        val keyboard = pm.getServiceInfo(ComponentName(context, HirzKeyboardService::class.java), 0)
        assertTrue(keyboard.enabled)
        assertTrue(keyboard.exported)
        assertEquals("android.permission.BIND_INPUT_METHOD", keyboard.permission)

        val focus = pm.getServiceInfo(ComponentName(context, LoginFocusService::class.java), 0)
        assertTrue(focus.enabled)
        assertTrue(focus.exported)
        assertEquals("android.permission.BIND_ACCESSIBILITY_SERVICE", focus.permission)
    }

    @Test
    fun h1ComponentExposureSyncsWithUserPreferencesAndActiveProfile() {
        val context = RuntimeEnvironment.getApplication()
        fun listed() = context.packageManager.getComponentEnabledSetting(ComponentName(context, LoginFocusService::class.java))
        // An older version left it off when the automatic switching was turned off.
        KeyboardSwitch.setAutomatic(context, false)
        ComponentExposure.setComponentEnabled(context, LoginFocusService::class.java, false)
        ComponentExposure.syncAll(context)
        assertEquals(PackageManager.COMPONENT_ENABLED_STATE_ENABLED, listed())

        // Where Android remembers that it was on, it must not start before the owner turns it on again. Later that stays.
        val key = android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        val remembered = "other.app/.Service:" + ComponentName(context, LoginFocusService::class.java).flattenToString()
        org.robolectric.Shadows.shadowOf(context).grantPermissions("android.permission.WRITE_SECURE_SETTINGS")
        ComponentExposure.setComponentEnabled(context, LoginFocusService::class.java, false)
        for (expected in listOf("other.app/.Service", remembered)) {
            android.provider.Settings.Secure.putString(context.contentResolver, key, remembered)
            ComponentExposure.syncAll(context)
            assertEquals(expected, android.provider.Settings.Secure.getString(context.contentResolver, key))
        }

        // The Settings page writes the preferences through these setters.
        for (automatic in listOf(true, false)) {
            KeyboardSwitch.setAutomatic(context, automatic)
            assertEquals(automatic, KeyboardSwitch.automaticEnabled(context))
            assertEquals(PackageManager.COMPONENT_ENABLED_STATE_ENABLED, listed())
        }
        assertFalse(KeyboardSwitch.returnsAfterFill(context))
        KeyboardSwitch.setReturnAfterFill(context, true)
        assertTrue(KeyboardSwitch.returnsAfterFill(context))

        context.getSharedPreferences(NativeVault.PREFS_NAME, Context.MODE_PRIVATE).edit().clear().commit()
        assertFalse(ComponentExposure.isQuickFillConfigured(context))
    }

    @Test
    fun h2PendingEnvelopeWrapsWithAsymmetricWrapKeyAndRejectsUnwrapped() {
        val kp = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        val change = JSONObject().put("username", "alice@example.org").put("password", "correct-horse-battery")
        val envelope = NativeVault.buildPendingEnvelope(kp.public, "profile-a", change)

        assertTrue(NativeVault.isAuthenticatedPendingEnvelope(envelope, "profile-a"))
        assertFalse(NativeVault.isAuthenticatedPendingEnvelope(envelope, "profile-b"))
        assertFalse(envelope.toString().contains("correct-horse-battery"))

        val opened = NativeVault.unwrapAndOpenWithPrivateKey(
            kp.private,
            envelope.getString("wrapped"),
            envelope.getString("data"),
        )
        assertEquals("profile-a", opened.getString(0))
        assertEquals("correct-horse-battery", opened.getJSONObject(1).getString("password"))
    }

    @Test
    fun h3BeginSnapshotAndPutDoNotAuthorizeWithoutExplicitAuthorize() {
        val context = RuntimeEnvironment.getApplication()
        FillMemory.clear()
        val generation = FillMemory.beginSnapshot(context)
        assertTrue(FillMemory.put(context, "profile-a", JSONArray().put("row"), generation))
        assertNotNull(FillMemory.read("profile-a"))
        assertFalse(FillMemory.isAuthorized("profile-a"))
        assertThrows(UserNotAuthenticatedException::class.java) { FillMemory.requireAuthorization("profile-a") }

        val now = SystemClock.elapsedRealtime()
        assertTrue(FillPicker.isVerifiedWithinWindow(now, now))
        assertTrue(FillPicker.isVerifiedWithinWindow(now, now + FillPicker.VERIFICATION_WINDOW_MS))
        assertFalse(FillPicker.isVerifiedWithinWindow(now, now + FillPicker.VERIFICATION_WINDOW_MS + 1))
        assertFalse(FillPicker.isVerifiedWithinWindow(-60001L, now))

        FillMemory.authorize(context, "profile-a")
        assertTrue(FillMemory.isAuthorized("profile-a"))
        assertFalse(FillMemory.isAuthorized("profile-b"))
        // Rejecting requireAuthorization() above clears once (+1), and authorize() clears again (+1).
        assertEquals(generation + 2, FillMemory.requireAuthorization("profile-a"))
        assertThrows(UserNotAuthenticatedException::class.java) { FillMemory.requireAuthorization("profile-b") }
        FillMemory.clear()
        assertFalse(FillMemory.isAuthorized("profile-a"))
    }

    @Test
    fun h3ScreenOffClearsAuthorizationAndCachedData() {
        val context = RuntimeEnvironment.getApplication()
        val generation = FillMemory.beginSnapshot(context)
        assertTrue(FillMemory.put(context, "profile-a", JSONArray().put("row"), generation))
        context.sendBroadcast(Intent(Intent.ACTION_SCREEN_OFF))
        shadowOf(Looper.getMainLooper()).idle()
        assertNull(FillMemory.read("profile-a"))
        assertFalse(FillMemory.isAuthorized("profile-a"))
    }

    @Test
    fun h4ForgetZeroesSnapshotPendingAndPasskeysEvenWhenInactive() {
        val context = RuntimeEnvironment.getApplication()
        val prefs = context.getSharedPreferences(NativeVault.PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit().clear().commit()
        val pendingA = JSONObject().put("profile", "vault-a").put("wrapped", "w").put("data", "d").toString()
        val pendingB = JSONObject().put("profile", "vault-b").put("wrapped", "w").put("data", "d").toString()
        val passkeyA = JSONObject().put("profile", "vault-a").put("id", "pk-a").toString()
        val passkeyB = JSONObject().put("profile", "vault-b").put("id", "pk-b").toString()

        prefs.edit()
            .putString("profile", "vault-b")
            .putString("keys", "k-b")
            .putString("records", "r-b")
            .putString("wrapped", "w-b")
            .putString("pending.a1", pendingA)
            .putString("pending.b1", pendingB)
            .putString("passkey.pk-a", passkeyA)
            .putString("passkey.pk-b", passkeyB)
            .commit()

        NativeVault.invalidateSnapshot(context, "vault-a", forget = true)

        assertFalse(prefs.contains("pending.a1"))
        assertFalse(prefs.contains("passkey.pk-a"))
        assertTrue(prefs.contains("pending.b1"))
        assertTrue(prefs.contains("passkey.pk-b"))
        assertEquals("vault-b", prefs.getString("profile", null))

        NativeVault.invalidateSnapshot(context, "vault-b", forget = true)
        assertTrue(prefs.all.isEmpty())
        assertNull(FillMemory.read("vault-b"))
    }

    @Test
    fun manifestDeclaresCloudBackupAndDeviceTransferExclusions() {
        val context = RuntimeEnvironment.getApplication()
        val appInfo = context.applicationInfo
        assertEquals(0, appInfo.flags and android.content.pm.ApplicationInfo.FLAG_ALLOW_BACKUP)
        assertNotEquals(0, context.resources.getIdentifier("data_extraction_rules", "xml", context.packageName))
        assertNotEquals(0, context.resources.getIdentifier("backup_rules", "xml", context.packageName))
    }
}
