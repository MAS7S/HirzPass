package app.hirz.vault

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.content.ContextCompat
import java.lang.ref.WeakReference
import org.json.JSONArray

/** Process-local cache. A lock also invalidates decryptions already in flight. */
internal object FillMemory {
    private var bytes: ByteArray? = null
    private var profile: String? = null
    private var authorizedProfile: String? = null
    private var authorized = false
    private var deadline = 0L
    private var generation = 0L
    private var watchedApplication = WeakReference<Context>(null)
    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { forget() }

    internal fun interactive(context: Context) =
        context.getSystemService(PowerManager::class.java)?.isInteractive == true &&
            context.getSystemService(KeyguardManager::class.java)?.isDeviceLocked == false

    @Synchronized internal fun watchScreen(context: Context) {
        val application = context.applicationContext
        if (watchedApplication.get() === application) return
        ContextCompat.registerReceiver(application, object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) { clear() }
        }, IntentFilter(Intent.ACTION_SCREEN_OFF), ContextCompat.RECEIVER_NOT_EXPORTED)
        watchedApplication = WeakReference(application)
    }

    @Synchronized fun authorize(context: Context, expectedProfile: String? = null) {
        watchScreen(context)
        clear()
        if (interactive(context)) {
            authorized = true
            authorizedProfile = expectedProfile
            startTimeout()
        }
    }

    private fun startTimeout() {
        deadline = SystemClock.elapsedRealtime() + 60000
        handler.removeCallbacks(timeout)
        handler.postDelayed(timeout, 60000)
    }

    @Synchronized fun isAuthorized(id: String? = null): Boolean {
        if (deadline != 0L && SystemClock.elapsedRealtime() >= deadline) {
            forget()
            return false
        }
        if (!authorized || deadline == 0L) return false
        if (id != null && authorizedProfile != null && id != authorizedProfile) return false
        return id == null || profile == null || id == profile
    }

    @Synchronized fun requireAuthorization(id: String? = null): Long {
        if (!isAuthorized(id)) {
            forget()
            throw android.security.keystore.UserNotAuthenticatedException()
        }
        return generation
    }

    /** For every lock. The open vault of autofill closes too. */
    fun clear() {
        forget()
        LoginSave.forget()
        FillVault.lock()
    }

    @Synchronized private fun forget() {
        bytes?.fill(0)
        bytes = null
        profile = null
        authorizedProfile = null
        authorized = false
        deadline = 0
        generation++
        handler.removeCallbacks(timeout)
    }

    @Synchronized fun read(id: String?): JSONArray? {
        if (bytes == null) return null
        if (SystemClock.elapsedRealtime() >= deadline || id != profile) { forget(); return null }
        return bytes?.let { JSONArray(String(it, Charsets.UTF_8)) }
    }

    @Synchronized fun beginSnapshot(context: Context): Long {
        watchScreen(context)
        clear()
        return generation
    }

    @Synchronized fun put(context: Context, id: String?, rows: JSONArray, expected: Long): Boolean {
        if (generation != expected || id == null || !interactive(context)) return false
        if (deadline != 0L && SystemClock.elapsedRealtime() >= deadline) { forget(); return false }
        bytes?.fill(0)
        profile = id
        bytes = rows.toString().toByteArray(Charsets.UTF_8)
        if (deadline == 0L) startTimeout()
        return true
    }
}
