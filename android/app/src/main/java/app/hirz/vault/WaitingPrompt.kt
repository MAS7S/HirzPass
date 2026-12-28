package app.hirz.vault

import android.app.Activity
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import androidx.annotation.RequiresApi
import com.getcapacitor.PluginCall

/**
 * Logins and passkeys that were saved outside the app are sealed with a key that Android opens only shortly after the
 * fingerprint or the screen lock. Opening the vault with the Master Password is neither, so the app asks here.
 */
@RequiresApi(30)
internal object WaitingPrompt {
    fun start(activity: Activity, call: PluginCall) {
        val profile = call.getString("profile").orEmpty()
        fun refuse() = call.reject("Device authentication cancelled or unavailable")
        if (activity.isFinishing || activity.isDestroyed || !NativeVault.isWaiting(activity, profile)) return refuse()
        try {
            BiometricPrompt.Builder(activity)
                .setTitle(activity.getString(R.string.app_name))
                .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
                .build().authenticate(CancellationSignal(), activity.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        FillMemory.authorize(activity, profile)
                        call.resolve()
                    }
                    override fun onAuthenticationError(code: Int, message: CharSequence) = refuse()
                })
        } catch (_: Exception) { refuse() }
    }
}
