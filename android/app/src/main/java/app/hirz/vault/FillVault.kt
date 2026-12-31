package app.hirz.vault

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.security.keystore.UserNotAuthenticatedException
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** A vault as the app saved it, with what opens it. [deviceKey] is the name of the key behind the fingerprint, if there is one. */
internal class SealedVault(
    val profile: String,
    val vaultId: String,
    val header: String,
    val deviceKey: String?,
    val deviceEnvelope: String?,
)

/**
 * The vault itself, opened for autofill. It opens nothing but the logins that it fills in, and those that [LoginSave] changes.
 *
 * It stays open for a minute, so that the next page of a login needs no second fingerprint. Whatever clears [FillMemory]
 * also closes it: the locked phone, the locked app, another vault or a new snapshot.
 */
internal object FillVault {
    const val SEALED = "sealed"
    /** What the core says when a vault is closed. */
    const val LOCKED = "vault is locked"
    private const val OPEN_MS = 60_000L
    private var core: VaultCore? = null
    private var profile: String? = null
    private var deadline = 0L
    private var generation = 0L
    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { lock() }

    /**
     * The vault that autofill must open, or null to go on with the copy in [NativeVault]: the switch is off, the library is
     * missing, or the vaults are not in the database. It throws when they are there but this one cannot be read: then the
     * copy, which the screen lock of the phone opens, must not quietly take its place.
     */
    fun find(context: Context, profile: String?): SealedVault? {
        if (profile == null || !VaultCore.usable()) return null
        val database = VaultDatabase.of(context)
        val row = database.saved("vaults", profile)
        if (row == null && database.holdsVaults()) throw VaultDatabaseException("no such vault")
        return row?.let { sealedVault(profile, it) }
    }

    /** Whether only the vault itself may fill in, also when it cannot be read now. */
    fun replacesCopy(context: Context, profile: String?): Boolean = try {
        find(context, profile) != null
    } catch (_: Exception) {
        true
    }

    /** Call it when the owner was checked, and give the answer to [open]. A lock in between makes that answer worthless. */
    @Synchronized fun begin(): Long {
        lock()
        return generation
    }

    /** Takes over [opened], or closes it when the phone or the app was locked since [begun]. */
    fun open(context: Context, profile: String, opened: VaultCore, begun: Long): Boolean {
        FillMemory.watchScreen(context)
        synchronized(this) {
            if (generation == begun && FillMemory.interactive(context)) {
                core = opened
                this.profile = profile
                deadline = SystemClock.elapsedRealtime() + OPEN_MS
                handler.postDelayed(timeout, OPEN_MS)
                return true
            }
        }
        opened.close()
        return false
    }

    @Synchronized private fun current(profile: String?): VaultCore? {
        // The timer can be late, for example when the phone slept.
        if (core != null && SystemClock.elapsedRealtime() >= deadline) lock()
        return core.takeIf { profile != null && profile == this.profile }
    }

    fun isOpen(profile: String?): Boolean = current(profile) != null

    /** Null when the vault is locked. A lock in the middle of [work] closes the vault, and [work] then fails. */
    fun <T> use(profile: String, work: (VaultCore) -> T): T? = current(profile)?.let(work)

    /** One login as it is in the vault now, or null when it is gone, is no login any more, or the vault is locked. */
    fun login(context: Context, profile: String, id: String): JSONObject? {
        val open = current(profile) ?: return null
        return try {
            val envelope = VaultDatabase.of(context).saved("records", profile, id)?.let(::fillableEnvelope) ?: return null
            val content = open.openRecord(id, envelope) ?: return null
            try { fillableLogin(id, content) } finally { content.fill(0) }
        } catch (error: Exception) {
            // A closed vault must not look open.
            if (error is VaultCoreException && error.message == LOCKED) synchronized(this) { if (core === open) lock() }
            null
        }
    }

    /** Whether autofill can fill in now. While the vault itself can be opened, the unlocked copy is not enough. */
    fun isUnlocked(context: Context, profile: String?): Boolean =
        isOpen(profile) || FillMemory.read(profile) != null && !replacesCopy(context, profile)

    /** Whether a login can be filled in at once. Otherwise the owner has to unlock first. */
    fun ready(context: Context, profile: String?): Boolean = FillMemory.interactive(context) && (isOpen(profile) ||
        // While the vault itself can be opened, an unlocked copy is not enough.
        FillMemory.isAuthorized(profile) && FillMemory.read(profile) != null && !replacesCopy(context, profile))

    /** What a list shows: names only from the vault, or whole logins from the copy. [complete] gives the login of a row. */
    @Throws(UserNotAuthenticatedException::class)
    fun rows(context: Context, vault: NativeVault): JSONArray {
        val profile = vault.profile
        if (!isOpen(profile)) {
            if (replacesCopy(context, profile)) throw UserNotAuthenticatedException()
            return vault.records()
        }
        return sealedRows(vault.index(waiting = false))
    }

    /** The whole login of a row from [rows], or null when it cannot be opened any more. */
    fun complete(context: Context, profile: String?, row: JSONObject): JSONObject? =
        if (!row.optBoolean(SEALED)) row else profile?.let { login(context, it, row.getString("id")) }

    @Synchronized fun lock() {
        handler.removeCallbacks(timeout)
        val open = core
        core = null
        profile = null
        deadline = 0
        generation++
        open?.close()
        // One that is being opened at this moment must not open any more. Only autofill uses the core. This stays inside the
        // lock: later it could close a vault that was opened after this one, which would then still look open.
        try { VaultCore.closeAll() } catch (_: VaultCoreException) { /* The number has changed, so open() refuses it. */ }
    }
}

/** The names in the index of the logins, as rows that hold nothing secret. */
internal fun sealedRows(index: JSONArray) = JSONArray(index.objects().map {
    JSONObject().put("id", it.getString("id")).put("title", it.optString("title")).put("username", it.optString("login"))
        .put("siteKey", it.optJSONObject("siteKey")).put(FillVault.SEALED, true)
})

/** From a row of `vaults` in [VaultDatabase]: its last column holds the vault as web/src/storage/vault-store.js saved it. */
internal fun sealedVault(profile: String, row: JSONArray): SealedVault {
    val saved = JSONObject(row.getString(4))
    val header = saved.getJSONObject("header")
    // The same rule as isVaultPasskeyUsable in web/src/crypto/passkey.js.
    val device = saved.optJSONObject("passkey")
        ?.takeIf { it.optBoolean("native") && it.optString("method") == "android-keystore-per-use" }
    // Without one of the two parts the master password still opens it.
    return SealedVault(profile, header.getString("vaultId"), header.toString(),
        device?.optString("credentialId")?.ifEmpty { null }, device?.optJSONObject("envelope")?.toString())
}

/** From a row of `records`. The app leaves a login out of autofill while two versions of it wait for a decision. */
internal fun fillableEnvelope(row: JSONArray): String? = if (row.isNull(3) || !row.isNull(5)) null else row.getString(3)

internal fun fillableLogin(id: String, content: ByteArray): JSONObject? {
    val saved = try { JSONObject(String(content, Charsets.UTF_8)) } catch (_: JSONException) { return null }
    // As in web/src/crypto/worker.js, only a text counts.
    fun text(name: String) = saved.opt(name) as? String
    if ((text("type") ?: "password") != "password" || saved.optBoolean("trashed")) return null
    return JSONObject().put("id", id).apply {
        for (name in listOf("title", "username", "password", "totp")) put(name, text(name).orEmpty())
    }
}
