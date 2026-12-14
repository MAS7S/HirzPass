package app.hirz.vault

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.view.inputmethod.InputMethodManager
import android.widget.Switch
import android.widget.Button
import android.widget.LinearLayout

class HirzKeyboardSettingsActivity : Activity() {
    companion object {
        const val PREFERENCES = "keyboard_settings"
        const val RETURN_AFTER_FILL = "return_after_fill"
        const val ENABLE_AUTOMATIC_SWITCHING = "enable_automatic_keyboard_switching"
    }

    private val args by lazy {
        rikka.shizuku.Shizuku.UserServiceArgs(android.content.ComponentName(this, KeyboardPermissionService::class.java))
            .daemon(false).processNameSuffix("keyboard_permission").version(1)
    }
    private val connection = object : android.content.ServiceConnection {
        override fun onServiceConnected(name: android.content.ComponentName, binder: android.os.IBinder) {
            Thread {
                val success = runCatching { IKeyboardPermission.Stub.asInterface(binder).grantKeyboardPermission() == 0 }.getOrDefault(false)
                runOnUiThread {
                    ComponentExposure.setShizukuProviderEnabled(this@HirzKeyboardSettingsActivity, false)
                    android.widget.Toast.makeText(this@HirzKeyboardSettingsActivity,
                        if (success) "Permission granted" else "Permission unavailable", android.widget.Toast.LENGTH_LONG).show()
                    runCatching { rikka.shizuku.Shizuku.unbindUserService(args, this, true) }
                }
            }.start()
        }
        override fun onServiceDisconnected(name: android.content.ComponentName) {}
    }
    private fun grantWithShizuku() {
        if (KeyboardSwitch.granted(this)) {
            ComponentExposure.setShizukuProviderEnabled(this, false)
            android.widget.Toast.makeText(this, "Permission granted", android.widget.Toast.LENGTH_LONG).show()
            return
        }
        ComponentExposure.setShizukuProviderEnabled(this, true)
        runCatching {
            if (!rikka.shizuku.Shizuku.pingBinder()) error("Shizuku unavailable")
            if (rikka.shizuku.Shizuku.checkSelfPermission() != android.content.pm.PackageManager.PERMISSION_GRANTED)
                rikka.shizuku.Shizuku.requestPermission(31)
            else rikka.shizuku.Shizuku.bindUserService(args, connection)
        }.onFailure {
            ComponentExposure.setShizukuProviderEnabled(this, false)
            android.widget.Toast.makeText(this, "Start Shizuku first", android.widget.Toast.LENGTH_LONG).show()
        }
    }
    private val permissionListener = rikka.shizuku.Shizuku.OnRequestPermissionResultListener { request, result ->
        if (request == 31) {
            if (result == android.content.pm.PackageManager.PERMISSION_GRANTED) grantWithShizuku()
            else ComponentExposure.setShizukuProviderEnabled(this, false)
        }
    }
    override fun onDestroy() {
        rikka.shizuku.Shizuku.removeRequestPermissionResultListener(permissionListener)
        runCatching { rikka.shizuku.Shizuku.unbindUserService(args, connection, true) }
        ComponentExposure.setShizukuProviderEnabled(this, false)
        super.onDestroy()
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        rikka.shizuku.Shizuku.addRequestPermissionResultListener(permissionListener)
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val padding = (16 * resources.displayMetrics.density).toInt()
            setPadding(padding, padding, padding, padding)
            addView(android.widget.TextView(context).apply {
                text = "Automatic switching · " + if (KeyboardSwitch.granted(context)) "Enabled" else "Permission required"
                setTextColor(android.graphics.Color.WHITE)
            })
            addView(Button(context).apply {
                text = "Copy ADB permission command"
                setOnClickListener {
                    val command = "adb shell pm grant $packageName android.permission.WRITE_SECURE_SETTINGS"
                    getSystemService(android.content.ClipboardManager::class.java)
                        .setPrimaryClip(android.content.ClipData.newPlainText("ADB", command))
                }
            })
            addView(Button(context).apply {
                text = "Login field detection"
                setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
            })
            addView(Button(context).apply {
                text = "Grant with Shizuku"
                setOnClickListener { grantWithShizuku() }
            })
            addView(Switch(context).apply {
                setText(R.string.keyboard_enable_automatic_switching)
                val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
                isChecked = preferences.getBoolean(ENABLE_AUTOMATIC_SWITCHING, true)
                setOnCheckedChangeListener { _, enabled ->
                    preferences.edit().putBoolean(ENABLE_AUTOMATIC_SWITCHING, enabled).apply()
                    ComponentExposure.syncLoginFocusService(this@HirzKeyboardSettingsActivity)
                    if (!enabled) KeyboardSwitch.restore(this@HirzKeyboardSettingsActivity)
                }
                if (android.os.Build.VERSION.SDK_INT >= 21) {
                    thumbTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.WHITE)
                    trackTintList = android.content.res.ColorStateList.valueOf(android.graphics.Color.rgb(33, 150, 243))
                }
            })
            addView(Switch(context).apply {
                setText(R.string.keyboard_return_after_fill)
                val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
                isChecked = preferences.getBoolean(RETURN_AFTER_FILL, false)
                setOnCheckedChangeListener { _, enabled ->
                    preferences.edit().putBoolean(RETURN_AFTER_FILL, enabled).apply()
                }
            })
            addView(Button(context).apply {
                setText(R.string.keyboard_enable)
                setOnClickListener { startActivity(Intent(Settings.ACTION_INPUT_METHOD_SETTINGS)) }
            })
            addView(Button(context).apply {
                setText(R.string.keyboard_select)
                setOnClickListener { getSystemService(InputMethodManager::class.java)?.showInputMethodPicker() }
            })
        })
    }
}
