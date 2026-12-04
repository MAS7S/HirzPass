package app.hirz.vault

import android.app.Activity
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Authorization UI shared with autofill. Secrets never travel in the activity intent. */
class VaultUnlockActivity : FillAuthentication() {
    override fun openPicker() { setResult(Activity.RESULT_OK); finish() }
}

internal class VaultUnlockKey(context: Context) {
    private val prefs = context.getSharedPreferences("device-unlock", Context.MODE_PRIVATE)
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun alias(id: String): String {
        require(id.matches(Regex("[a-f0-9]{32}")))
        return "hirz.unlock.$id"
    }
    fun enroll(id: String, secret: ByteArray) {
        val name = alias(id)
        require(secret.size == 32 && !keys.containsAlias(name))
        val spec = KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes("GCM").setEncryptionPaddings("NoPadding")
            .setUserAuthenticationRequired(true)
        if (Build.VERSION.SDK_INT >= 30) spec.setUserAuthenticationParameters(15, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
        else spec.setUserAuthenticationValidityDurationSeconds(15)
        val generator = KeyGenerator.getInstance("AES", "AndroidKeyStore")
        generator.init(spec.build())
        val key = generator.generateKey()
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            check(prefs.edit().putString(name, Base64.encodeToString(cipher.iv + cipher.doFinal(secret), Base64.NO_WRAP)).commit())
        } catch (error: Exception) { remove(id); throw error }
    }
    fun unlock(id: String): ByteArray {
        val name = alias(id)
        val data = Base64.decode(requireNotNull(prefs.getString(name, null)), Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, keys.getKey(name, null) as SecretKey, GCMParameterSpec(128, data, 0, 12))
        return cipher.doFinal(data, 12, data.size - 12)
    }
    fun remove(id: String) {
        val name = alias(id)
        keys.deleteEntry(name)
        prefs.edit().remove(name).apply()
    }
}
