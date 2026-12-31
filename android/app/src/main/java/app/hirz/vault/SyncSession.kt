package app.hirz.vault

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONException
import org.json.JSONObject

/** The account that may upload while the app is closed. [refreshToken] signs in to the server and opens no vault. */
internal class SyncAccount(val uid: String, val refreshToken: String) {
    fun isSame(other: SyncAccount?) = other != null && uid == other.uid && refreshToken == other.refreshToken
}

/**
 * Keeps the sign-in of the current account for [CloudPush], because the page of the app that holds it does not run then.
 *
 * It is sealed with a key that never leaves the Android Keystore. That key asks nobody for a fingerprint: an upload runs
 * while the phone is locked, and what it uploads is sealed already. The app takes the sign-in away when the owner logs out.
 */
internal object SyncSession {
    private const val KEY = "hirz.sync.session.v1"
    private const val STORE = "AndroidKeyStore"
    private const val IV_BYTES = 12

    // Android never backs up this folder.
    internal fun file(context: Context) = File(context.noBackupFilesDir, "sync-session")
    private val keys get() = KeyStore.getInstance(STORE).apply { load(null) }

    @Synchronized fun save(context: Context, account: SyncAccount) {
        if (account.isSame(read(context))) return
        val text = JSONObject().put("uid", account.uid).put("token", account.refreshToken).toString().toByteArray()
        val sealed = try {
            try {
                seal(text)
            } catch (_: GeneralSecurityException) {
                // A key that Android has ended seals nothing any more, so a new one takes its place.
                keys.deleteEntry(KEY)
                seal(text)
            }
        } finally {
            text.fill(0)
        }
        val saved = AtomicFile(file(context))
        val out = saved.startWrite()
        try {
            out.write(sealed)
            saved.finishWrite(out)
        } catch (error: IOException) {
            saved.failWrite(out)
            throw error
        }
    }

    /** Also true for one that cannot be opened now. */
    fun isSaved(context: Context) = file(context).exists()

    /** Null when nobody is signed in, or when it cannot be opened. The app then brings it again at its next start. */
    @Synchronized fun read(context: Context): SyncAccount? {
        val content = try {
            val sealed = AtomicFile(file(context)).readFully()
            if (sealed.size <= IV_BYTES) return null
            val key = keys.getKey(KEY, null) ?: return null
            Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, sealed, 0, IV_BYTES))
                doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
            }
        } catch (_: Exception) {
            return null // There is none, or Android has ended its key.
        }
        return try {
            JSONObject(String(content)).run { SyncAccount(getString("uid"), getString("token")) }
        } catch (_: JSONException) {
            null
        } finally {
            content.fill(0)
        }
    }

    /** Ends the sign-in of this account here. Another account keeps its own. It throws when something stays behind. */
    @Synchronized fun forget(context: Context, uid: String) {
        val saved = read(context)
        if (saved == null || saved.uid == uid) delete(context)
    }

    /** The server refused this sign-in for good. A newer one of the same account stays. */
    @Synchronized fun refused(context: Context, account: SyncAccount) {
        if (account.isSame(read(context))) delete(context)
    }

    private fun delete(context: Context) {
        runCatching { keys.deleteEntry(KEY) } // Without its key, no copy of the file can be opened.
        AtomicFile(file(context)).delete()
        if (file(context).exists()) throw IOException("the sign-in is still here")
    }

    private fun seal(content: ByteArray): ByteArray = Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.ENCRYPT_MODE, keys.getKey(KEY, null) ?: newKey())
        iv.also { check(it.size == IV_BYTES) } + doFinal(content)
    }

    private fun newKey(): SecretKey = KeyGenerator.getInstance("AES", STORE).apply {
        init(KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
    }.generateKey()
}
