package app.hirz.vault

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricPrompt
import androidx.fragment.app.FragmentActivity
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.security.KeyStore
import java.security.ProviderException
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

/** A prompt belongs to the calling WebView activity. No secret crosses an activity boundary. */
internal class VaultUnlockPrompt(private val activity: FragmentActivity) {
    private var prompt: BiometricPrompt? = null

    fun start(call: PluginCall) {
        if (prompt != null || activity.isFinishing || activity.isDestroyed) {
            call.reject("Device unlock unavailable")
            return
        }
        val id = call.getString("id").orEmpty()
        val enroll = call.getBoolean("enroll", false) == true
        // The name of another way to go on, in place of Cancel. Back still cancels.
        val other = call.getString("other")?.takeIf { it.isNotBlank() }
        var created = false
        val keys = try { VaultUnlockKey(activity) } catch (_: Exception) {
            call.reject("Device unlock unavailable"); return
        }
        fun cleanup() {
            if (created) runCatching { keys.remove(id) }
            created = false
            prompt = null
        }
        try {
            val cipher = if (enroll) {
                val key = keys.create(id)
                created = true
                Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
            } else keys.decryptCipher(id)
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle(activity.getString(R.string.app_name))
                .setAllowedAuthenticators(BIOMETRIC_STRONG)
                .setNegativeButtonText(other ?: activity.getString(android.R.string.cancel))
                .build()
            prompt = BiometricPrompt(activity, VaultUnlockCallback(
                succeeded = { result ->
                    var secret: ByteArray? = null
                    try {
                        check(!activity.isDestroyed && !activity.isFinishing && result.cryptoObject?.cipher === cipher)
                        secret = if (enroll) {
                            ByteArray(32).also { bytes ->
                                SecureRandom().nextBytes(bytes)
                                try { keys.save(id, cipher, bytes) } catch (e: Exception) { bytes.fill(0); throw e }
                            }
                        } else keys.open(id, cipher)
                        check(secret.size == 32)
                        // Opening a vault also lets it take over the logins and passkeys that wait for it.
                        call.getString("vault")?.takeIf { it.isNotEmpty() }?.let { FillMemory.authorize(activity, it) }
                        call.resolve(JSObject().put("secret", Base64.encodeToString(secret, Base64.NO_WRAP)))
                        created = false
                    } catch (_: Exception) { call.reject("Device unlock unavailable") }
                    finally { secret?.fill(0); cleanup() }
                },
                ended = { reason ->
                    cleanup()
                    call.reject("Device authentication cancelled or unavailable", reason)
                },
                otherWay = other != null
            ))
            prompt!!.authenticate(info, BiometricPrompt.CryptoObject(cipher))
        } catch (_: Exception) {
            cleanup()
            call.reject("Device unlock unavailable")
        }
    }

    fun cancel() { prompt?.cancelAuthentication() }
}

/** `ended` gets "closed" after a timeout or a closed prompt, "lockout" after too many tries, "password" when the person chose
 *  the other way, otherwise null. */
internal class VaultUnlockCallback(
    private val succeeded: (BiometricPrompt.AuthenticationResult) -> Unit,
    private val ended: (String?) -> Unit,
    private val otherWay: Boolean = false
) : BiometricPrompt.AuthenticationCallback() {
    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = succeeded(result)

    // One failed read. The system prompt stays open for more tries and counts them itself.
    override fun onAuthenticationFailed() = Unit

    override fun onAuthenticationError(code: Int, message: CharSequence) = ended(when (code) {
        BiometricPrompt.ERROR_TIMEOUT, BiometricPrompt.ERROR_CANCELED,
        BiometricPrompt.ERROR_USER_CANCELED -> "closed"
        BiometricPrompt.ERROR_NEGATIVE_BUTTON -> if (otherWay) "password" else "closed"
        BiometricPrompt.ERROR_LOCKOUT, BiometricPrompt.ERROR_LOCKOUT_PERMANENT -> "lockout"
        else -> null
    })
}

internal class VaultUnlockKey(private val context: Context) {
    private val prefs = context.getSharedPreferences("device-unlock", Context.MODE_PRIVATE)
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun alias(id: String): String {
        require(id.matches(Regex("[a-f0-9]{32}")))
        return "hirz.unlock.v2.$id"
    }

    fun create(id: String): SecretKey {
        val name = alias(id)
        require(!keys.containsAlias(name))
        fun generate(strongBox: Boolean): SecretKey {
            val spec = KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256).setBlockModes("GCM").setEncryptionPaddings("NoPadding")
                .setUserAuthenticationRequired(true).setInvalidatedByBiometricEnrollment(true)
            if (Build.VERSION.SDK_INT >= 30) spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
            else @Suppress("DEPRECATION") spec.setUserAuthenticationValidityDurationSeconds(-1)
            if (Build.VERSION.SDK_INT >= 28) spec.setIsStrongBoxBacked(strongBox)
            return KeyGenerator.getInstance("AES", "AndroidKeyStore").run { init(spec.build()); generateKey() }
        }
        val key = if (Build.VERSION.SDK_INT >= 28 &&
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)) {
            try { generate(true) } catch (_: ProviderException) { generate(false) }
            catch (_: java.security.InvalidAlgorithmParameterException) { generate(false) }
        } else generate(false)
        try {
            val info = SecretKeyFactory.getInstance(key.algorithm, "AndroidKeyStore")
                .getKeySpec(key, KeyInfo::class.java) as KeyInfo
            @Suppress("DEPRECATION")
            check(info.isInsideSecureHardware && info.isUserAuthenticationRequirementEnforcedBySecureHardware)
            return key
        } catch (e: Exception) {
            keys.deleteEntry(name)
            throw e
        }
    }

    fun save(id: String, cipher: Cipher, secret: ByteArray) {
        val wrapped = cipher.iv + cipher.doFinal(secret)
        check(prefs.edit().putString(alias(id), Base64.encodeToString(wrapped, Base64.NO_WRAP)).commit())
    }

    private fun wrapped(id: String) = Base64.decode(requireNotNull(prefs.getString(alias(id), null)), Base64.NO_WRAP)
    fun decryptCipher(id: String): Cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(Cipher.DECRYPT_MODE, keys.getKey(alias(id), null), GCMParameterSpec(128, wrapped(id), 0, 12))
    }
    fun open(id: String, cipher: Cipher): ByteArray {
        val data = wrapped(id)
        return cipher.doFinal(data, 12, data.size - 12)
    }
    fun remove(id: String) {
        for (name in listOf(alias(id), "hirz.unlock.$id")) {
            if (keys.containsAlias(name)) keys.deleteEntry(name)
            check(prefs.edit().remove(name).commit())
        }
    }
}
