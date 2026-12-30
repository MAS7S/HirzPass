package app.hirz.vault

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.service.autofill.Dataset
import android.view.WindowManager
import android.view.autofill.AutofillId
import android.view.autofill.AutofillManager
import android.view.autofill.AutofillValue
import com.getcapacitor.JSObject

open class FillAuthentication : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        confirm(state)
    }

    /**
     * Opens the vault itself and then the picker. When that is not possible, the owner of the phone opens the copy of the
     * logins in [NativeVault], with a fingerprint or the screen lock.
     */
    protected fun confirm(state: Bundle?) {
        val profile = intent.getStringExtra("profile")
        if (isConfirmed(profile)) return openPicker()
        val vault = try {
            FillVault.find(this, profile)
        } catch (_: Exception) {
            android.widget.Toast.makeText(this, R.string.fill_master_failed, android.widget.Toast.LENGTH_LONG).show()
            finish()
            return
        }
        if (vault != null) {
            // An old suggestion can still name the vault that was active before.
            if (NativeVault.activeProfile(this) != profile) { finish(); return }
            unlock = FillUnlock(this, vault) { openPicker() }.also { it.start() }
            return
        }
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            val prompt = android.hardware.biometrics.BiometricPrompt.Builder(this)
                .setTitle(getString(R.string.app_name))
                .setSubtitle(intent.getStringExtra("host") ?: intent.getStringExtra("pkg") ?: "")
                .setAllowedAuthenticators(android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG or
                    android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL)
                .build()
            prompt.authenticate(cancel, mainExecutor, object : android.hardware.biometrics.BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: android.hardware.biometrics.BiometricPrompt.AuthenticationResult) {
                    if (!isFinishing && !isDestroyed) {
                        FillMemory.authorize(this@FillAuthentication, intent.getStringExtra("profile"))
                        openPicker()
                    }
                }
                override fun onAuthenticationError(code: Int, message: CharSequence) { finish() }
            })
            return
        }
        if (state != null) return
        val confirmation = getSystemService(KeyguardManager::class.java)
            ?.createConfirmDeviceCredentialIntent(getString(R.string.app_name), intent.getStringExtra("host") ?: intent.getStringExtra("pkg"))
        if (confirmation == null) finish() else startActivityForResult(confirmation, 1)
    }

    /** Whether the owner was asked a moment ago and need not be asked again. */
    protected open fun isConfirmed(profile: String?) = false

    private val cancel = android.os.CancellationSignal()
    private var unlock: FillUnlock? = null

    override fun onDestroy() {
        unlock?.stop()
        cancel.cancel()
        super.onDestroy()
    }

    @Deprecated("Framework activity result")
    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        super.onActivityResult(request, result, data)
        if (request == 1 && result == RESULT_OK) {
            FillMemory.authorize(this@FillAuthentication, intent.getStringExtra("profile"))
            openPicker()
        } else finish()
    }

    protected open fun openPicker() {
        startActivity(Intent(this, FillPicker::class.java).apply {
            putExtras(this@FillAuthentication.intent.extras ?: Bundle())
            putExtra("verifiedAt", SystemClock.elapsedRealtime())
            addFlags(Intent.FLAG_ACTIVITY_FORWARD_RESULT)
        })
        finish()
    }
}

// Uses the same local WebView origin and vault unlock flow as the main activity.
// Only this private activity can return a credential to the Android framework.
class FillPicker : MainActivity() {
    override fun onCreate(state: Bundle?) {
        if (intent.getBooleanExtra("quick", false)) setTheme(R.style.HirzQuickPicker)
        super.onCreate(state)
        if (intent.getBooleanExtra("quick", false)) {
            val metrics = resources.displayMetrics
            window.setLayout((metrics.widthPixels * 0.94).toInt(), (metrics.heightPixels * 0.82).toInt())
        }
    }

    private var used = false
    fun target(): JSObject? {
        val profile = intent.getStringExtra("profile")
        if (used || isFinishing || !isVerifiedWithinWindow(intent.getLongExtra("verifiedAt", -60001L), SystemClock.elapsedRealtime()) ||
            !FillMemory.isAuthorized(profile) || (profile != null && NativeVault.activeProfile(this) != profile)) return null
        return JSObject().apply {
            put("pkg", intent.getStringExtra("pkg"))
            put("signature", intent.getStringExtra("signature"))
            put("host", intent.getStringExtra("host") ?: "")
            put("recordId", intent.getStringExtra("recordId"))
            put("nativeApp", intent.getBooleanExtra("nativeApp", false))
            put("manual", true)
            put("unknown", intent.hasExtra("unknownId"))
            put("quick", intent.getBooleanExtra("quick", false))
        }
    }

    fun deliver(username: String, password: String, otp: String, field: String): Boolean {
        val profile = intent.getStringExtra("profile")
        if (target() == null || !FillMemory.isAuthorized(profile) || NativeVault.activeProfile(this) != profile) {
            finish()
            return false
        }
        used = true
        val dataset = Dataset.Builder(presentation())
        val userId = intent.getParcelableExtra<AutofillId>("usernameId")
        val passId = intent.getParcelableExtra<AutofillId>("passwordId")
        val otpId = intent.getParcelableExtra<AutofillId>("otpId")
        intent.getParcelableExtra<AutofillId>("unknownId")?.let {
            dataset.setValue(it, AutofillValue.forText(when (field) {
                "password" -> password
                "otp" -> otp
                else -> username
            }))
        }
        userId?.let { dataset.setValue(it, AutofillValue.forText(username)) }
        passId?.let { dataset.setValue(it, AutofillValue.forText(password)) }
        if (otp.isNotEmpty() && (otpId != null || field == "otp")) {
            runCatching { SensitiveClipboard.copy(this, otp, 15_000L) }
        }
        otpId?.let { dataset.setValue(it, AutofillValue.forText(otp)) }
        setResult(RESULT_OK, Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, dataset.build()))
        finish()
        return true
    }

    companion object {
        internal const val VERIFICATION_WINDOW_MS = 60000L

        internal fun isVerifiedWithinWindow(verifiedAt: Long, nowElapsedRealtime: Long): Boolean =
            nowElapsedRealtime - verifiedAt in 0L..VERIFICATION_WINDOW_MS
    }
}
