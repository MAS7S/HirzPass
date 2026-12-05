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
