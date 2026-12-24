package app.hirz.vault

import android.app.Activity
import android.content.ComponentName
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import rikka.shizuku.Shizuku

/** Gets the permission that switches keyboards through Shizuku. Its provider is enabled only during a request. */
internal class KeyboardPermission(private val activity: Activity) {
    private val main = Handler(Looper.getMainLooper())
    private val timeout = Runnable { finish(UNAVAILABLE) }
    private var done: ((String) -> Unit)? = null
    private val args by lazy {
        Shizuku.UserServiceArgs(ComponentName(activity, KeyboardPermissionService::class.java))
            .daemon(false).processNameSuffix("keyboard_permission").version(1)
    }
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            Thread {
                val success = runCatching { IKeyboardPermission.Stub.asInterface(binder).grantKeyboardPermission() == 0 }.getOrDefault(false)
                main.post { finish(if (success) GRANTED else UNAVAILABLE) }
            }.start()
        }
        override fun onServiceDisconnected(name: ComponentName) {}
    }
    private val listener = Shizuku.OnRequestPermissionResultListener { request, result ->
        if (request == REQUEST && done != null) {
            if (result == PackageManager.PERMISSION_GRANTED) bind() else finish(UNAVAILABLE)
        }
    }

    /** Runs on the main thread. Calls [result] once with [GRANTED], [UNAVAILABLE] or [NOT_RUNNING]. */
    fun request(result: (String) -> Unit) {
        close()
        done = result
        if (KeyboardSwitch.granted(activity)) return finish(GRANTED)
        main.postDelayed(timeout, WAIT_MS)
        ComponentExposure.setShizukuProviderEnabled(activity, true)
        runCatching {
            if (!Shizuku.pingBinder()) error("Shizuku unavailable")
            Shizuku.addRequestPermissionResultListener(listener)
            if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) Shizuku.requestPermission(REQUEST)
            else bind()
        }.onFailure { finish(NOT_RUNNING) }
    }

    fun close() = finish(UNAVAILABLE)

    private fun bind() {
        runCatching { Shizuku.bindUserService(args, connection) }.onFailure { finish(NOT_RUNNING) }
    }

    private fun finish(outcome: String) {
        val callback = done ?: return
        done = null
        main.removeCallbacks(timeout)
        runCatching { Shizuku.removeRequestPermissionResultListener(listener) }
        runCatching { Shizuku.unbindUserService(args, connection, true) }
        ComponentExposure.setShizukuProviderEnabled(activity, false)
        callback(outcome)
    }

    companion object {
        const val GRANTED = "granted"
        const val UNAVAILABLE = "unavailable"
        const val NOT_RUNNING = "notRunning"
        private const val REQUEST = 31
        private const val WAIT_MS = 60_000L
    }
}
