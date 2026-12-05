package app.hirz.vault

import android.content.Intent
import android.os.Looper
import android.security.keystore.UserNotAuthenticatedException
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class VaultSessionSecurityTest {
    @Test fun synchronizedRotationClearsOnlyTheAffectedSnapshot() {
        val context = RuntimeEnvironment.getApplication()
        val prefs = context.getSharedPreferences("autofill-v1", android.content.Context.MODE_PRIVATE)
        val edit = prefs.edit().putString("profile", "active")
        for (key in listOf("keys", "records", "wrapped", "pending.save", "passkey.site")) edit.putString(key, "fixture")
        assertTrue(edit.commit())
        val generation = FillMemory.beginSnapshot(context)
        assertTrue(FillMemory.put(context, "active", JSONArray().put("fixture"), generation))
        NativeVault.invalidateSnapshot(context, "other")
        assertTrue(prefs.contains("wrapped"))
        assertNotNull(FillMemory.read("active"))
        NativeVault.invalidateSnapshot(context, "active")
        assertEquals(setOf("pending.save", "passkey.site"), prefs.all.keys)
        assertNull(FillMemory.read("active"))
        assertFalse(FillMemory.put(context, "active", JSONArray(), generation))
    }

    @Test fun screenOffRevokesCachedRowsAndInFlightDecryptions() {
        val context = RuntimeEnvironment.getApplication()
        val generation = FillMemory.beginSnapshot(context)
        val rows = JSONArray().put("fixture")
        assertTrue(FillMemory.put(context, "profile", rows, generation))
        assertEquals("fixture", FillMemory.read("profile")?.getString(0))
        context.sendBroadcast(Intent(Intent.ACTION_SCREEN_OFF))
        shadowOf(Looper.getMainLooper()).idle()
        assertNull(FillMemory.read("profile"))
        assertFalse(FillMemory.put(context, "profile", rows, generation))
        assertThrows(UserNotAuthenticatedException::class.java) { FillMemory.requireAuthorization() }
    }
}
