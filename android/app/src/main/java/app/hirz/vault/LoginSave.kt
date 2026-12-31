package app.hirz.vault

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.WindowManager
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

/** A login that Android gave to HirzPass. It waits in [NativeVault] under [token] until it is in the vault. */
internal class LoginToSave(val profile: String, val token: String, val change: JSONObject)

/**
 * Saves a login into the vault itself, so that nobody has to open the app for it. It always waits in [NativeVault] first,
 * sealed. Whatever does not work here stays there, and the app takes it over at its next unlock, as before.
 */
internal object LoginSave {
    private const val ASK_MS = 60_000L
    /** As MAX_RECORD_PLAINTEXT_BYTES in web/src/crypto/password-history.js. The app knows what to leave out of a larger one. */
    const val MAX_BYTES = 30 * 1024
    private var asked: LoginToSave? = null
    private var deadline = 0L
    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { forget() }
    val worker = Executors.newSingleThreadExecutor()

    /** Whether the fingerprint opens the vault now. A new finger on the phone ends its key until the app is opened. */
    internal var asks: (Context, SealedVault) -> Boolean = { context, vault ->
        vault.deviceKey != null && vault.deviceEnvelope != null && runCatching { VaultUnlockKey(context).decryptCipher(vault.deviceKey) }.isSuccess
    }

    /** Every lock does this too. The login still waits, sealed. */
    @Synchronized fun forget() { asked = null; handler.removeCallbacks(timeout) }

    /** The login for the window that asks for the fingerprint. Only this process knows it, only for a minute, and it is given once. */
    @Synchronized fun take(token: String?): LoginToSave? =
        asked?.takeIf { it.token == token && SystemClock.elapsedRealtime() < deadline }?.also { forget() }

    @Synchronized internal fun ask(context: Context, login: LoginToSave): PendingIntent {
        forget()
        asked = login
        deadline = SystemClock.elapsedRealtime() + ASK_MS
        handler.postDelayed(timeout, ASK_MS)
        val intent = Intent(context, LoginSaveActivity::class.java).putExtra("token", login.token)
            .putExtra("host", login.change.optString("host").ifEmpty { login.change.optString("page") }.ifEmpty { null })
            .putExtra("pkg", login.change.optString("pkg"))
        return PendingIntent.getActivity(context, 1, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_CANCEL_CURRENT)
    }

    /**
     * Saves [login] at once while autofill has the vault open. Otherwise it gives the window that asks for the fingerprint,
     * or null: then the login waits for the app. Without a fingerprint for the vault nobody is asked, because the master
     * password after every login would be too much.
     */
    fun start(context: Context, login: LoginToSave): PendingIntent? {
        val vault = try { FillVault.find(context, login.profile) } catch (_: Exception) { null } ?: return null
        if (FillVault.isOpen(login.profile)) {
            val application = context.applicationContext
            worker.execute { FillVault.use(login.profile) { save(application, vault, it, login) } }
            return null
        }
        return if (Build.VERSION.SDK_INT >= 28 && asks(context, vault)) ask(context, login) else null
    }

    /** True when the login is in the vault. It throws nothing. */
    fun save(context: Context, vault: SealedVault, core: VaultCore, login: LoginToSave): Boolean = try {
        val database = VaultDatabase.of(context)
        // The same name that the app gives it, so the app never makes a second record of it.
        val id = login.change.optString("recordId").ifEmpty { login.token.removePrefix("pending.").replace("-", "") }
        val row = database.saved("records", vault.profile, id)
        val parent = row?.let { requireNotNull(fillableEnvelope(it)) } // The app asks about two versions, or a deleted record.
        val previous = parent?.let { envelope ->
            val content = requireNotNull(core.openRecord(id, envelope))
            try { JSONObject(String(content, Charsets.UTF_8)) } finally { content.fill(0) }
        }
        val merged = requireNotNull(mergedLogin(login.change, previous, System.currentTimeMillis()))
        val text = savedText(merged)
        val bytes = text.toByteArray()
        check(bytes.size <= MAX_BYTES)
        val revision = (parent?.let { JSONObject(it).getLong("revision") } ?: 0L) + 1
        val envelope = core.sealRecord(id, revision, bytes)
        val waiting = NativeVault(context)
        database.save(vault.profile, id, parent, envelope, unchanged = { now ->
            // The app may have taken it over while this window waited, and the owner may have changed it since.
            waiting.waits(login.token) && NativeVault.activeProfile(context) == vault.profile && sealedVault(vault.profile, now).header == vault.header
        }) { saved ->
            val content = checkNotNull(core.openRecord(id, saved))
            try { check(content.contentEquals(text.toByteArray())) } finally { content.fill(0) }
        }
        // It is saved. When one of these fails, the app does the rest.
        runCatching { BackgroundSync.request(context) }
        runCatching { waiting.addToIndex(vault.profile, id, merged) }
        runCatching { waiting.acknowledge(login.token) }
        handler.post { HirzDevicePlugin.passkeySaved() }
        true
    } catch (_: Exception) {
        false
    }
}

/** As JSON.stringify writes it. Android writes "/" as "\/", and half of a pair as it is, which would become "?". */
internal fun savedText(record: JSONObject): String {
    val text = record.toString().replace("\\/", "/")
    return StringBuilder(text.length).apply {
        for ((at, char) in text.withIndex()) {
            val paired = if (char.isHighSurrogate()) text.getOrNull(at + 1)?.isLowSurrogate() == true
                else text.getOrNull(at - 1)?.isHighSurrogate() == true
            if (char.isSurrogate() && !paired) append("\\u").append(char.code.toString(16)) else append(char)
        }
    }.toString()
}

private fun JSONObject.word(name: String) = opt(name) as? String ?: ""
private fun JSONObject.time(name: String) = (opt(name) as? Number)?.takeIf { it is Int || it is Long }?.toLong()?.takeIf { it >= 0 } ?: 0L

/**
 * The record that the app would save for this login: `mergeAutofillChange` in web/src/autofill-save.js, with the same cases
 * in tests/fixtures/autofill-saves.json. `time` in the change is when the owner typed it. Null when only the app can decide.
 */
internal fun mergedLogin(change: JSONObject, previous: JSONObject?, now: Long): JSONObject? {
    val password = change.opt("password") as? String ?: return null
    if (change.word("recordId").isEmpty() != (previous == null)) return null
    val site = change.word(if (change.optBoolean("browser")) "host" else "page")
    val login = previous ?: JSONObject().put("type", "password")
        .put("title", listOf("host", "page", "pkg").map(change::word).firstOrNull { it.isNotEmpty() } ?: return null)
        .put("username", change.word("username")).put("password", password)
        .put("url", if (site.isEmpty()) "" else "https://$site")
    if (previous != null) {
        if ((previous.opt("type") as? String ?: "password") != "password" || previous.optBoolean("trashed")) return null
        val before = previous.word("password")
        val history = passwordHistory(previous.optJSONArray("passwordHistory"))
        val at = change.time("time").let { if (it in 1 until now) it else now }
        // It waited while the password changed again, so it only goes into the history.
        val late = before != password && previous.time("passwordChangedAt") > at
        if (late) {
            if (history.none { it.word("password") == password }) history.add(0, JSONObject().put("password", password).put("changedAt", at))
        } else {
            change.word("username").ifEmpty { null }?.let { login.put("username", it) }
            login.put("password", password)
        }
        if (before != password && !late) {
            val since = listOf("passwordChangedAt", "modifiedAt").map(previous::time).firstOrNull { it > 0 } ?: now
            val known = history.firstOrNull()?.let { it.word("password") == before && it.time("changedAt") == since } == true
            if (before.isNotEmpty() && !known) history.add(0, JSONObject().put("password", before).put("changedAt", since))
            // Nobody here knows the address of the owner, which the app writes down.
            login.put("passwordChangedAt", at).put("lastUpdatedByEmail", "")
        }
        login.put("passwordHistory", JSONArray(history.take(MAX_HISTORY)))
    }
    val signature = change.word("signature")
    if (!change.optBoolean("browser") && signature.isNotEmpty()) {
        val pkg = change.word("pkg")
        val apps = login.optJSONArray("androidApps")?.objects()?.filter { it.opt("pkg") is String && it.opt("signature") is String }.orEmpty()
            .ifEmpty { login.word("androidPackage").ifEmpty { null }?.let { listOf(JSONObject().put("pkg", it).put("signature", login.word("androidSigner"))) }.orEmpty() }
        val own = apps.firstOrNull { it.word("pkg") == pkg && it.word("signature") == signature } ?: JSONObject().put("pkg", pkg).put("signature", signature)
        login.put("androidApps", JSONArray(listOf(own) + apps.filter { it.word("pkg") != pkg })).put("androidPackage", pkg).put("androidSigner", signature)
    }
    return login.put("modifiedAt", now)
}

private const val MAX_HISTORY = 15

/** As `sanitizePasswordHistory` in web/src/crypto/password-history.js. */
private fun passwordHistory(saved: JSONArray?): MutableList<JSONObject> = saved?.let { rows ->
    (0 until rows.length()).mapNotNull(rows::optJSONObject).filter { it.word("password").isNotEmpty() }.take(MAX_HISTORY).map { entry ->
        JSONObject().put("password", entry.word("password")).put("changedAt", entry.time("changedAt")).apply {
            entry.word("updatedByEmail").trim().take(254).ifEmpty { null }?.let { put("updatedByEmail", it) }
        }
    }
}.orEmpty().toMutableList()

/** Asks for the fingerprint after the owner chose to save a login, and opens the vault only for that. Autofill stays locked. */
class LoginSaveActivity : Activity() {
    private var unlock: FillUnlock? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        // As in SiteCredentialAuth: only the question is seen, no empty box and no dark layer of this window.
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT))
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.setWindowAnimations(0)
        val login = LoginSave.take(intent.getStringExtra("token"))
        val vault = login?.let { runCatching { FillVault.find(this, it.profile) }.getOrNull() }
        if (login == null || vault == null || NativeVault.activeProfile(this) != login.profile) return finish()
        unlock = FillUnlock(this, vault, object : UnlockUse {
            override fun opened(core: VaultCore, begun: Long): Boolean {
                FillMemory.watchScreen(this@LoginSaveActivity)
                if (!FillMemory.interactive(this@LoginSaveActivity)) { core.close(); return false }
                val context = applicationContext
                LoginSave.worker.execute {
                    core.use { LoginSave.save(context, vault, it, login) }
                    runOnUiThread { finish() }
                }
                return true
            }
            override fun locked() = finish()
            override fun cancelled() = finish()
        }).also { it.start() }
    }

    override fun onDestroy() {
        unlock?.stop()
        super.onDestroy()
    }
}
