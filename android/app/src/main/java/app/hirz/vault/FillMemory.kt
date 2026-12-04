package app.hirz.vault

import android.content.*
import android.os.*
import org.json.JSONArray

/** Process-local, bounded secret bytes. Never persisted. */
internal object FillMemory {
    private var bytes: ByteArray? = null
    private var profile: String? = null
    private var deadline = 0L
    private var installed = false
    private var authorizedUntil = 0L
    @Synchronized fun authorize() { authorizedUntil = SystemClock.elapsedRealtime() + 60000 }
    @Synchronized fun requireAuthorization() {
        if (SystemClock.elapsedRealtime() >= authorizedUntil) throw android.security.keystore.UserNotAuthenticatedException()
    }
    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { clear() }
    @Synchronized fun clear() {
        bytes?.fill(0)
        bytes = null
        profile = null
        deadline = 0
        authorizedUntil = 0
        handler.removeCallbacks(timeout)
    }
    @Synchronized fun read(id: String?): JSONArray? {
        if (bytes == null) return null
        if (SystemClock.elapsedRealtime() >= deadline || id != profile) { clear(); return null }
        return bytes?.let { JSONArray(String(it, Charsets.UTF_8)) }
    }
    @Synchronized fun put(context: Context, id: String?, rows: JSONArray) {
        clear()
        if (id == null) return
        if (!installed) {
            androidx.core.content.ContextCompat.registerReceiver(context.applicationContext, object : BroadcastReceiver() {
                override fun onReceive(context: Context, intent: Intent) { clear() }
            }, IntentFilter(Intent.ACTION_SCREEN_OFF), androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED)
            installed = true
        }
        authorize()
        profile = id
        bytes = rows.toString().toByteArray(Charsets.UTF_8)
        deadline = SystemClock.elapsedRealtime() + 60000
        handler.postDelayed(timeout, 60000)
    }
}
