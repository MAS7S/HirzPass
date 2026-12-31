package app.hirz.vault

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.security.KeyStoreException
import android.security.keystore.UserNotAuthenticatedException
import androidx.annotation.RequiresApi
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricPrompt
import androidx.credentials.provider.BiometricPromptData
import java.security.GeneralSecurityException
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import org.json.JSONObject

/** A vault that was opened only to save one passkey. */
internal class OpenedVault(val sealed: SealedVault, val core: VaultCore)

/** Cancelling and saving can meet at the same moment. This lets only one of them happen. */
internal class SaveGate {
    private enum class State { OPEN, SAVING, ENDED }
    private val state = AtomicReference(State.OPEN)

    /** False when the window was left already. From now on it cannot be left until [reopen] or [end]. */
    fun save(): Boolean = state.compareAndSet(State.OPEN, State.SAVING)
    fun reopen() { state.compareAndSet(State.SAVING, State.OPEN) }
    /** False while something is being saved. */
    fun leave(): Boolean = state.compareAndSet(State.OPEN, State.ENDED) || state.get() == State.ENDED
    fun end() = state.set(State.ENDED)
}

/**
 * Saves a new passkey into the vault itself, so that nobody has to open the app for it. [NativeVault] gets a copy under the
 * same id: signing in uses that one until the app has written its next snapshot, and the app never makes a second record.
 * When the vault cannot take it, only [NativeVault] keeps it, and the app takes it over later.
 *
 * [confirmOwner] checks the owner for that second way, because its key opens only after a fingerprint or the screen lock.
 */
internal class PasskeySave(
    private val context: Context,
    private val waiting: NativeVault,
    private val gate: SaveGate,
    private val confirmOwner: () -> PasskeyFailure?,
) {
    /** When this returns, the passkey is stored and was read back. It throws when nothing may be announced as saved. */
    fun save(profile: String, account: JSONObject, opened: OpenedVault?) {
        val id = NativeVault.newId()
        begin()
        if (opened != null) {
            if (intoVault(opened, id, account)) {
                // Without this copy the passkey signs in only after the app was open once. It is safe in the vault all the same.
                fun copied() = runCatching { waiting.savePasskey(profile, account, id) }.isSuccess
                if (!copied() && !copied()) passkeyTrace("SAVE", "NO_COPY")
                return
            }
            opened.core.close()
            checkAgain(profile)
        }
        try {
            try {
                waiting.keepPasskey(profile, account, id)
            } catch (error: UserNotAuthenticatedException) {
                // What closed the vault, such as a new snapshot of the open app, also ends the check, sometimes only after
                // the answer. That took a moment, so the second time nothing is in the way.
                if (opened == null) throw error
                checkAgain(profile)
                waiting.keepPasskey(profile, account, id)
            }
        } catch (error: Exception) {
            throw error as? CredentialFailure ?: PasskeyFailure.SAVE_FAILED.error()
        }
    }

    /** Nothing is saved yet, so the owner can still cancel here. */
    private fun checkAgain(profile: String) {
        gate.reopen()
        if (waiting.profile != profile) throw PasskeyFailure.SAVE_FAILED.error()
        confirmOwner()?.let { throw it.error() }
        begin()
    }

    private fun begin() {
        if (!gate.save()) throw PasskeyFailure.BIOMETRIC_CANCELLED.error()
    }

    /** The same record that the app would save for this passkey. */
    private fun intoVault(opened: OpenedVault, id: String, account: JSONObject): Boolean = try {
        val (vault, core) = opened.sealed to opened.core
        // Android writes "/" as "\/". JSON.stringify in the app does not, and an escaped "/" is the only place where that can stand.
        val text = account.toString().replace("\\/", "/")
        val envelope = core.sealRecord(id, 1, text.toByteArray())
        VaultDatabase.of(context).add(vault.profile, id, envelope, unchanged = { row ->
            NativeVault.activeProfile(context) == vault.profile && sealedVault(vault.profile, row).header == vault.header
        }) { saved ->
            val content = checkNotNull(core.openRecord(id, saved))
            try { check(content.contentEquals(text.toByteArray())) } finally { content.fill(0) }
        }
        passkeyTrace("SAVE", "VAULT")
        BackgroundSync.request(context)
        true
    } catch (_: Exception) {
        passkeyTrace("SAVE", "WAITING")
        false
    }
}

/**
 * From Android 15 on, the window of Android asks for the fingerprint itself. A check alone does not open a vault, so Android
 * gets the locked key of the vault along with it, and that one fingerprint opens the key. Nobody can use the key before.
 */
internal object PasskeyTap {
    class Key(val name: String, private val cipher: Cipher) {
        fun open(context: Context): ByteArray = try {
            VaultUnlockKey(context).open(name, cipher)
        } catch (error: GeneralSecurityException) {
            // This Android does not pass the key on. From now on only HirzPass asks, so that one fingerprint is enough again.
            if (!expired(error)) context.getSharedPreferences(NAME, Context.MODE_PRIVATE).edit().putString(REFUSED, Build.FINGERPRINT).apply()
            throw error
        }

        /** Android ends a prepared key when other apps need many of them. That says nothing about the next time. */
        private fun expired(error: Throwable) = Build.VERSION.SDK_INT >= 33 && generateSequence(error) { it.cause }
            .any { it is KeyStoreException && it.numericErrorCode == KeyStoreException.ERROR_KEY_OPERATION_EXPIRED }
    }

    private const val NAME = "passkey-tap"
    /** The version of Android that did not open the key. An update of Android gets another try. */
    private const val REFUSED = "refused"
    private const val WAIT_MS = 300_000L
    private var ready: Triple<String, Key, Long>? = null

    /** What Android asks for, or null when HirzPass has to ask by itself. [token] finds the key again. */
    fun prompt(context: Context, vault: SealedVault, token: String): BiometricPromptData? {
        if (Build.VERSION.SDK_INT < 35 || vault.deviceKey == null || vault.deviceEnvelope == null || context.singleTapPrompt() == null) return null
        if (context.getSharedPreferences(NAME, Context.MODE_PRIVATE).getString(REFUSED, null) == Build.FINGERPRINT) return null
        val cipher = try {
            VaultUnlockKey(context).decryptCipher(vault.deviceKey).takeIf(::isPassedOn)
        } catch (_: Exception) {
            null // For example a new fingerprint on the phone, which ends the key.
        } ?: return null
        put(token, Key(vault.deviceKey, cipher))
        return BiometricPromptData(BiometricPrompt.CryptoObject(cipher), BIOMETRIC_STRONG)
    }

    @RequiresApi(35)
    private fun isPassedOn(cipher: Cipher) = android.hardware.biometrics.BiometricPrompt.CryptoObject(cipher).operationHandle != 0L

    @Synchronized internal fun put(token: String, key: Key) { ready = Triple(token, key, SystemClock.elapsedRealtime()) }

    /** Gives the key once. It is gone when Android ended the app in between. */
    @Synchronized fun take(token: String?): Key? {
        val (name, key, since) = ready ?: return null
        if (name != token) return null
        ready = null
        return key.takeIf { SystemClock.elapsedRealtime() - since < WAIT_MS }
    }
}
