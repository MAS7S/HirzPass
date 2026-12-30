package app.hirz.vault

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.SharedPreferences
import android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.RequiresApi
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction
import java.util.concurrent.Executors

/** What happens with the vault that [FillUnlock] opened. */
internal interface UnlockUse {
    /** The fingerprint was right, and the vault opens now. Any thread may say so. */
    fun confirmed() = Unit
    /** Takes over the vault, or gives false when it is not wanted any more. [begun] is from [FillVault.begin]. */
    fun opened(core: VaultCore, begun: Long): Boolean
    /** Something locked every vault while this one opened. */
    fun locked()
    fun cancelled()
}

/**
 * Opens a vault with the fingerprint, through the same key as the app itself. Without a fingerprint it asks for the master
 * password: the screen lock of the phone cannot open a vault.
 */
internal class FillUnlock(private val activity: Activity, private val vault: SealedVault, private val use: UnlockUse) {
    /** For autofill, where the result goes to [FillVault]. */
    constructor(activity: Activity, vault: SealedVault, done: () -> Unit) : this(activity, vault, object : UnlockUse {
        override fun opened(core: VaultCore, begun: Long) = FillVault.open(activity, vault.profile, core, begun).also { if (it) done() }
        override fun locked() = activity.finish()
        override fun cancelled() = activity.finish()
    })

    private val cancel = CancellationSignal()
    private val attempts = VaultAttempts(activity.getSharedPreferences(VaultAttempts.NAME, Context.MODE_PRIVATE))
    private var dialog: AlertDialog? = null

    fun start() {
        if (Build.VERSION.SDK_INT < 28 || vault.deviceKey == null || vault.deviceEnvelope == null) return askPassword()
        try {
            askFingerprint(vault.deviceKey, vault.deviceEnvelope)
        } catch (_: Exception) {
            askPassword() // For example a new fingerprint on the phone, which ends the key.
        }
    }

    /** With the key that the window of Android has just opened. When it is not open after all, HirzPass asks by itself. */
    fun start(key: PasskeyTap.Key) {
        unlock({
            val secret = key.open(activity) // Only this proves that the owner was there, not the word of that window.
            if (!gone()) use.confirmed()
            VaultCore.unlockWithDevice(secret, vault.header, requireNotNull(vault.deviceEnvelope))
        }) { start() }
    }

    fun stop() {
        cancel.cancel()
        dialog?.dismiss()
        dialog = null
    }

    @RequiresApi(28)
    private fun askFingerprint(name: String, envelope: String) {
        val keys = VaultUnlockKey(activity)
        val cipher = keys.decryptCipher(name)
        BiometricPrompt.Builder(activity)
            .setTitle(activity.getString(R.string.app_name))
            .setSubtitle(activity.intent.getStringExtra("host") ?: activity.intent.getStringExtra("pkg") ?: "")
            .setNegativeButton(activity.getString(R.string.fill_master_use), activity.mainExecutor) { _, _ -> askPassword() }
            .apply { if (Build.VERSION.SDK_INT >= 30) setAllowedAuthenticators(BIOMETRIC_STRONG) }
            .build()
            .authenticate(BiometricPrompt.CryptoObject(cipher), cancel, activity.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    if (gone()) return
                    use.confirmed()
                    unlock({ VaultCore.unlockWithDevice(keys.open(name, cipher), vault.header, envelope) }) { askPassword() }
                }

                override fun onAuthenticationError(code: Int, message: CharSequence) = when (code) {
                    BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_CANCELED,
                    BiometricPrompt.BIOMETRIC_ERROR_TIMEOUT -> use.cancelled()
                    else -> askPassword() // No fingerprint on this phone, or too many tries.
                }
            })
    }

    private fun gone() = activity.isFinishing || activity.isDestroyed

    /** The owner was just checked, or typed the password. Opening takes a moment, so it runs beside the window. */
    private fun unlock(open: () -> VaultCore, failed: (Exception) -> Unit) {
        if (gone()) return
        val begun = FillVault.begin()
        worker.execute {
            val result = try { Result.success(open()) } catch (error: Exception) { Result.failure(error) }
            activity.runOnUiThread {
                val core = result.getOrNull()
                if (gone()) core?.close()
                else if (core == null) (result.exceptionOrNull() as Exception).let { if (it.message == FillVault.LOCKED) { stop(); use.locked() } else failed(it) }
                else {
                    stop()
                    if (!use.opened(core, begun)) use.locked()
                }
            }
        }
    }

    private fun askPassword() {
        if (gone() || dialog != null) return
        val space = (20 * activity.resources.displayMetrics.density).toInt()
        val field = EditText(activity).apply {
            setHint(R.string.fill_master)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            isSaveEnabled = false
        }
        val problem = TextView(activity).apply {
            visibility = View.GONE
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        val asking = AlertDialog.Builder(activity).setTitle(R.string.app_name)
            .setView(LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(space, space / 2, space, 0)
                addView(field)
                addView(problem)
            })
            .setPositiveButton(R.string.fill_master_open, null)
            .setNegativeButton(android.R.string.cancel) { _, _ -> use.cancelled() }
            .setOnCancelListener { use.cancelled() }
            .create()
        asking.setCanceledOnTouchOutside(false)
        // A dialog has a window of its own, which screenshots could show.
        asking.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        asking.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE)
        dialog = asking
        asking.show()
        val confirm = asking.getButton(AlertDialog.BUTTON_POSITIVE)
        fun show(text: Int?) {
            confirm.isEnabled = text != R.string.fill_master_opening
            field.isEnabled = confirm.isEnabled
            problem.visibility = if (text == null) View.GONE else View.VISIBLE
            text?.let(problem::setText)
        }
        fun submit() {
            if (gone() || !confirm.isEnabled || field.text.isEmpty()) return
            if (attempts.mustWait(vault.vaultId)) return show(R.string.fill_master_later)
            val password = field.text.utf8()
            field.text.clear()
            show(R.string.fill_master_opening)
            unlock({
                try {
                    attempts.attempt(vault.vaultId) { VaultCore.unlockWithPassword(password, vault.header) }
                } finally {
                    password.fill(0) // Also when it had to wait.
                }
            }) { error ->
                show(when {
                    error is VaultAttempts.TooEarly -> R.string.fill_master_later
                    error.message == VaultAttempts.WRONG -> R.string.fill_master_wrong
                    else -> R.string.fill_master_failed
                })
            }
        }
        confirm.setOnClickListener { submit() }
        field.setOnEditorActionListener { _, action, _ -> (action == EditorInfo.IME_ACTION_DONE).also { if (it) submit() } }
        field.requestFocus()
    }

    private companion object {
        val worker = Executors.newSingleThreadExecutor()
    }
}

/** The bytes that TextEncoder in the web app makes of the same text. No String with the password is left in memory. */
internal fun CharSequence.utf8(): ByteArray {
    val letters = CharArray(length) { this[it] }
    val encoder = Charsets.UTF_8.newEncoder().onMalformedInput(CodingErrorAction.REPLACE)
        .replaceWith(byteArrayOf(0xEF.toByte(), 0xBF.toByte(), 0xBD.toByte()))
    val buffer = encoder.encode(CharBuffer.wrap(letters))
    return ByteArray(buffer.remaining()).also {
        buffer.get(it)
        buffer.array().fill(0)
        letters.fill('\u0000')
    }
}

/** Slows down guessing the master password, by the same rule as web/src/crypto/attempts.js. */
internal class VaultAttempts(private val prefs: SharedPreferences, private val now: () -> Long = System::currentTimeMillis) {
    class TooEarly : Exception()

    /** One check at a time, also from two windows. Otherwise several guesses could start before the first one counts. */
    fun <T> attempt(vaultId: String, verify: () -> T): T = synchronized(Companion) {
        if (mustWait(vaultId)) throw TooEarly()
        try {
            verify().also { succeeded(vaultId) }
        } catch (error: VaultCoreException) {
            if (error.message == WRONG) failed(vaultId)
            throw error
        }
    }

    fun mustWait(vaultId: String): Boolean = prefs.getLong("$vaultId.until", 0) - now() in 1..MAX_DELAY

    fun succeeded(vaultId: String) {
        prefs.edit().remove("$vaultId.failures").remove("$vaultId.until").commit()
    }

    fun failed(vaultId: String) {
        val count = (prefs.getInt("$vaultId.failures", 0).coerceAtLeast(0) + 1).coerceAtMost(MAX_FAILURES)
        val delay = if (count < 3) 0 else (1000L shl (count - 3)).coerceAtMost(MAX_DELAY)
        prefs.edit().putInt("$vaultId.failures", count).putLong("$vaultId.until", now() + delay).commit()
    }

    companion object {
        const val NAME = "fill-attempts"
        /** What vault-core says when a key does not open the vault. */
        const val WRONG = "vault authentication failed"
        private const val MAX_DELAY = 60_000L
        private const val MAX_FAILURES = 9
    }
}
