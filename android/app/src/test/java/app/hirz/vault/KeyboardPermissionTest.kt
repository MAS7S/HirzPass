package app.hirz.vault

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.os.Looper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.TimeUnit
import rikka.shizuku.ShizukuProvider

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class KeyboardPermissionTest {
    private val context = RuntimeEnvironment.getApplication()
    private val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    private val shizuku = ShizukuProvider.MANAGER_APPLICATION_ID

    private fun providerEnabled() = ComponentExposure.isEnabled(context, ShizukuProvider::class.java)

    @Test
    fun withoutShizukuTheProviderStaysOffAndTheDownloadPageOpens() {
        var outcome: String? = null
        KeyboardPermission(activity).request { outcome = it }
        assertEquals(KeyboardPermission.NOT_INSTALLED, outcome)
        assertFalse(providerEnabled())

        assertTrue(KeyboardPermission.openShizuku(activity))
        val page = shadowOf(activity).nextStartedActivity
        assertEquals(Intent.ACTION_VIEW, page.action)
        assertEquals("https://shizuku.rikka.app/download/", page.dataString)
    }

    @Test
    fun anUnconnectedShizukuKeepsTheProviderOnUntilThePermissionIsThere() {
        val packages = shadowOf(context.packageManager)
        packages.installPackage(PackageInfo().apply { packageName = shizuku })
        val main = ComponentName(shizuku, "$shizuku.Main")
        packages.addActivityIfNotPresent(main)
        packages.addIntentFilterForActivity(main, IntentFilter(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) })

        var outcome: String? = null
        val permission = KeyboardPermission(activity)
        permission.request { outcome = it }
        shadowOf(Looper.getMainLooper()).idle()
        assertNull("Shizuku gets time to connect", outcome)
        assertTrue(providerEnabled())
        shadowOf(Looper.getMainLooper()).idleFor(4, TimeUnit.SECONDS)
        assertEquals(KeyboardPermission.NOT_RUNNING, outcome)
        assertTrue(providerEnabled())
        assertTrue(KeyboardPermission.openShizuku(activity))
        assertEquals(main, shadowOf(activity).nextStartedActivity.component)

        shadowOf(context).grantPermissions("android.permission.WRITE_SECURE_SETTINGS")
        permission.request { outcome = it }
        assertEquals(KeyboardPermission.GRANTED, outcome)
        assertFalse(providerEnabled())
    }
}
