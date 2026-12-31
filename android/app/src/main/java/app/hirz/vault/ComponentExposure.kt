package app.hirz.vault

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.service.quicksettings.TileService
import android.view.autofill.AutofillManager

/** Keeps optional exported components tied to explicit user opt-in and active vault state. */
internal object ComponentExposure {
    fun isEnabled(context: Context, cls: Class<*>): Boolean {
        val state = runCatching {
            context.packageManager.getComponentEnabledSetting(ComponentName(context, cls))
        }.getOrDefault(PackageManager.COMPONENT_ENABLED_STATE_DEFAULT)
        return state == PackageManager.COMPONENT_ENABLED_STATE_ENABLED
    }

    fun setComponentEnabled(context: Context, cls: Class<*>, enabled: Boolean) {
        val desired = if (enabled) {
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED
        } else {
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        }
        runCatching {
            context.packageManager.setComponentEnabledSetting(
                ComponentName(context, cls),
                desired,
                PackageManager.DONT_KILL_APP,
            )
        }
    }

    fun setShizukuProviderEnabled(context: Context, enabled: Boolean) {
        setComponentEnabled(context, rikka.shizuku.ShizukuProvider::class.java, enabled)
    }

    /**
     * Android lists the login field detection, and runs it only once the owner turned it on there or in HirzPass. Older versions
     * took it off the list together with the automatic switching of keyboards. Some versions of Android remember then that it was
     * on, and would start it by themselves.
     */
    fun listLoginDetection(context: Context) {
        val state = runCatching {
            context.packageManager.getComponentEnabledSetting(ComponentName(context, LoginFocusService::class.java))
        }.getOrNull()
        if (state == PackageManager.COMPONENT_ENABLED_STATE_DISABLED && LoginDetectionSettings.enabled(context)) {
            LoginDetectionSettings.write(context, false)
        }
        setComponentEnabled(context, LoginFocusService::class.java, true)
    }

    fun isQuickFillConfigured(context: Context): Boolean {
        if (NativeVault.activeProfile(context) == null) return false
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        val autofill = context.getSystemService(AutofillManager::class.java)
        return autofill?.hasEnabledAutofillServices() == true
    }

    fun syncQuickFillTile(context: Context) {
        val configured = isQuickFillConfigured(context)
        setComponentEnabled(context, HirzQuickFillTile::class.java, configured)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            runCatching {
                TileService.requestListeningState(
                    context,
                    ComponentName(context, HirzQuickFillTile::class.java),
                )
            }
        }
    }

    fun syncAll(context: Context) {
        listLoginDetection(context)
        syncQuickFillTile(context)
        if (KeyboardSwitch.granted(context)) {
            setShizukuProviderEnabled(context, false)
        }
    }
}
