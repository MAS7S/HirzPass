package app.hirz.vault

import androidx.annotation.Keep
import java.util.concurrent.atomic.AtomicLong

/** A failure of the native vault core. The message never holds vault data. */
@Keep
class VaultCoreException(message: String) : RuntimeException(message)

/**
 * One unlocked vault of the shared Rust core (`crates/hirz-android`). The data key never leaves the native library.
 * Open it with `use`, so that it is closed and its key wiped after an error as well. A vault that nobody closed is closed
 * when Java cleans it up, on every Android version, but nobody knows when that is. [closeAll] is for a locked phone.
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
        VaultCoreNative.sealRecord(this, handle.get(), id, revision, payload)
    }

    /** Gives the encrypted mark that tells other devices about a deletion. */
    fun sealDeletion(id: String, revision: Long): String = VaultCoreNative.sealDeletion(this, handle.get(), id, revision)

    /** Gives the contents of a record, or null for a deletion. The caller wipes them after use. */
    fun openRecord(id: String, envelope: String): ByteArray? = VaultCoreNative.openRecord(this, handle.get(), id, envelope)

    /** Wipes the key. Closing again does nothing, and every other call then fails. */
    override fun close() {
        val open = handle.getAndSet(CLOSED)
        if (open != CLOSED) VaultCoreNative.close(open)
    }

    /** java.lang.ref.Cleaner needs Android 13, and the app runs from Android 7. */
    @Suppress("unused", "ProtectedInFinal")
    protected fun finalize() = close()

    companion object {
        private const val CLOSED = 0L

        /**
         * Whether the app may use this core: the build switches it on, and its library loads on this phone. Ask before
         * anything else, and keep to the way without it when the answer is no.
         */
        fun usable(): Boolean = BuildConfig.NATIVE_CORE && load()

        /** Opens the vault with the 32 bytes that Android keeps behind the fingerprint. */
        fun unlockWithDevice(secret: ByteArray, header: String, envelope: String): VaultCore = consume(secret) {
            needLibrary()
            opened(VaultCoreNative.unlockWithDevice(secret, header, envelope))
        }

        /** Opens the vault with the UTF-8 bytes of the master password. */
        fun unlockWithPassword(password: ByteArray, header: String): VaultCore = consume(password) {
            needLibrary()
            opened(VaultCoreNative.unlockWithPassword(password, header))
        }

        /**
         * Closes every open vault, and one that is being unlocked at this moment does not open any more. Each key is wiped at
         * once, or when a call that is still running on its vault ends. Does nothing, and loads no library, before the first
         * unlock.
         */
        fun closeAll() {
            if (loaded == true) VaultCoreNative.closeAll()
        }

        fun newRecordId(): String {
            needLibrary()
            return VaultCoreNative.newRecordId()
        }

        /** Null until something needs the library. One that is missing or damaged is not tried again before the next start. */
        @Volatile private var loaded: Boolean? = null

        @Synchronized private fun load(): Boolean = loaded ?: try {
            System.loadLibrary("hirz_android")
            true
        } catch (_: LinkageError) {
            false
        }.also { loaded = it }

        /** An ordinary failure instead of an Error, which would end the app. */
        private fun needLibrary() {
            if (!load()) throw VaultCoreException("the vault core is missing")
        }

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

/**
 * The companion of [VaultCore] loads the library before the first call.
 * [owner] is the vault of the handle. As an argument it stays in memory until the call returns, so Java cannot clean it up,
 * and close it, while it is at work.
 */
private object VaultCoreNative {
    @JvmStatic external fun unlockWithPassword(password: ByteArray, header: String): Long
    @JvmStatic external fun unlockWithDevice(secret: ByteArray, header: String, envelope: String): Long
    @JvmStatic external fun sealRecord(owner: VaultCore, handle: Long, id: String, revision: Long, payload: ByteArray): String
    @JvmStatic external fun sealDeletion(owner: VaultCore, handle: Long, id: String, revision: Long): String
    @JvmStatic external fun openRecord(owner: VaultCore, handle: Long, id: String, envelope: String): ByteArray?
    @JvmStatic external fun newRecordId(): String
    @JvmStatic external fun close(handle: Long)
    @JvmStatic external fun closeAll()
}
