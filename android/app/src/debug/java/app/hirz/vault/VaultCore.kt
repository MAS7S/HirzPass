package app.hirz.vault

import androidx.annotation.Keep
import java.util.concurrent.atomic.AtomicLong

/** A failure of the native vault core. The message never holds vault data. */
@Keep
class VaultCoreException(message: String) : RuntimeException(message)

/**
 * One unlocked vault of the shared Rust core (`crates/hirz-android`). The data key never leaves the native library.
 * Open it with `use`, so that it is closed and its key wiped after an error as well.
 *
 * Passwords, device secrets and record contents come in only as byte arrays. Each call wipes the array it was given,
 * also when it fails. Headers and envelopes are encrypted, so they are plain text.
 *
 * Unlocking takes a moment and a lot of memory. Never call it on the main thread.
 */
class VaultCore private constructor(handle: Long) : AutoCloseable {
    private val handle = AtomicLong(handle)

    /** Gives the encrypted envelope of [payload], the UTF-8 JSON of a record, exactly as it is. */
    fun sealRecord(id: String, revision: Long, payload: ByteArray): String = consume(payload) {
        VaultCoreNative.sealRecord(handle.get(), id, revision, payload)
    }

    /** Gives the encrypted mark that tells other devices about a deletion. */
    fun sealDeletion(id: String, revision: Long): String = VaultCoreNative.sealDeletion(handle.get(), id, revision)

    /** Gives the contents of a record, or null for a deletion. The caller wipes them after use. */
    fun openRecord(id: String, envelope: String): ByteArray? = VaultCoreNative.openRecord(handle.get(), id, envelope)

    /** Wipes the key. Closing again does nothing, and every other call then fails. */
    override fun close() {
        val open = handle.getAndSet(CLOSED)
        if (open != CLOSED) VaultCoreNative.close(open)
    }

    companion object {
        private const val CLOSED = 0L

        /** Opens the vault with the 32 bytes that Android keeps behind the fingerprint. */
        fun unlockWithDevice(secret: ByteArray, header: String, envelope: String): VaultCore = consume(secret) {
            opened(VaultCoreNative.unlockWithDevice(secret, header, envelope))
        }

        /** Opens the vault with the UTF-8 bytes of the master password. */
        fun unlockWithPassword(password: ByteArray, header: String): VaultCore = consume(password) {
            opened(VaultCoreNative.unlockWithPassword(password, header))
        }

        fun newRecordId(): String = VaultCoreNative.newRecordId()

        /** The library throws when it cannot open a vault. This makes sure that no answer without a vault gets through. */
        private fun opened(handle: Long): VaultCore {
            if (handle == CLOSED) throw VaultCoreException("the vault core failed")
            return VaultCore(handle)
        }

        private inline fun <T> consume(secret: ByteArray, use: () -> T): T = try {
            use()
        } finally {
            secret.fill(0)
        }
    }
}

/** Loads the library at its first call. That is inside `consume`, so a missing library leaves no secret behind. */
private object VaultCoreNative {
    init {
        System.loadLibrary("hirz_android")
    }

    @JvmStatic external fun unlockWithPassword(password: ByteArray, header: String): Long
    @JvmStatic external fun unlockWithDevice(secret: ByteArray, header: String, envelope: String): Long
    @JvmStatic external fun sealRecord(handle: Long, id: String, revision: Long, payload: ByteArray): String
    @JvmStatic external fun sealDeletion(handle: Long, id: String, revision: Long): String
    @JvmStatic external fun openRecord(handle: Long, id: String, envelope: String): ByteArray?
    @JvmStatic external fun newRecordId(): String
    @JvmStatic external fun close(handle: Long)
}
