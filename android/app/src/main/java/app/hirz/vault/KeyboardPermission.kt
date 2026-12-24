package app.hirz.vault

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import rikka.shizuku.Shizuku
import rikka.shizuku.ShizukuProvider

/**
 * Gets the permission that switches keyboards through Shizuku.
 *
 * Shizuku connects to an app only when one of the two starts, and only while the app's provider is enabled. The first
 * request enables the provider, and it stays enabled until Shizuku has connected, so that a later request can succeed.
 */
internal class KeyboardPermission(private val activity: Activity) {
    private val main = Handler(Looper.getMainLooper())
    private val timeout = Runnable { finish(UNAVAILABLE) }
    private val notConnected = Runnable { finish(NOT_RUNNING) }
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
    private val connected = Shizuku.OnBinderReceivedListener { if (done != null) ask() }
    private val listener = Shizuku.OnRequestPermissionResultListener { request, result ->
        if (request == REQUEST && done != null) {
            if (result == PackageManager.PERMISSION_GRANTED) bind() else finish(UNAVAILABLE)
        }
    }

    /** Runs on the main thread. Calls [result] once with one of the outcomes below. */
    fun request(result: (String) -> Unit) {
        close()
        done = result
        if (KeyboardSwitch.granted(activity)) return finish(GRANTED)
        if (!installed(activity)) return finish(NOT_INSTALLED)
        main.postDelayed(timeout, WAIT_MS)
        main.postDelayed(notConnected, CONNECT_MS)
        ComponentExposure.setShizukuProviderEnabled(activity, true)
        runCatching { Shizuku.addBinderReceivedListenerSticky(connected) }.onFailure { finish(NOT_RUNNING) }
    }

    private fun ask() {
        main.removeCallbacks(notConnected)
        runCatching {
            Shizuku.removeBinderReceivedListener(connected)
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
        main.removeCallbacks(notConnected)
        runCatching { Shizuku.removeBinderReceivedListener(connected) }
        runCatching { Shizuku.removeRequestPermissionResultListener(listener) }
        runCatching { Shizuku.unbindUserService(args, connection, true) }
        if (outcome != NOT_RUNNING) ComponentExposure.setShizukuProviderEnabled(activity, false)
        callback(outcome)
    }

    companion object {
        const val GRANTED = "granted"
        const val UNAVAILABLE = "unavailable"
        const val NOT_RUNNING = "notRunning"
        const val NOT_INSTALLED = "notInstalled"
        private const val REQUEST = 31
        private const val WAIT_MS = 60_000L
        private const val CONNECT_MS = 3_000L
        private const val DOWNLOAD_PAGE = "https://shizuku.rikka.app/download/"

        @JvmStatic
        fun installed(context: Context) =
            runCatching { context.packageManager.getPackageInfo(ShizukuProvider.MANAGER_APPLICATION_ID, 0) }.isSuccess

        /** Opens the Shizuku app, or its official download page if it is not installed. */
        @JvmStatic
        fun openShizuku(activity: Activity) = runCatching {
            activity.startActivity(
                if (installed(activity)) activity.packageManager.getLaunchIntentForPackage(ShizukuProvider.MANAGER_APPLICATION_ID)!!
                else Intent(Intent.ACTION_VIEW, Uri.parse(DOWNLOAD_PAGE)),
            )
        }.isSuccess
    }
}
