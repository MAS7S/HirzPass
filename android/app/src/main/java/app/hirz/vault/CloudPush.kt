package app.hirz.vault

import android.content.Context
import android.os.SystemClock
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.FormBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** RETRY: the server cannot be reached or is busy. Everything else that is left waits for the app or for the next change. */
internal enum class PushResult { DONE, RETRY }

/** An answer of the server that is not a success: only the status and names, such as TOKEN_EXPIRED or FAILED_PRECONDITION. */
internal class CloudRefusal(val status: Int, val reason: String = "", val kind: String = "") : IOException("the server answered $status") {
    val passes get() = status == 408 || status == 429 || status >= 500
}

private val cloudClient by lazy {
    OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).callTimeout(45, TimeUnit.SECONDS).build()
}

/**
 * Uploads the changes that wait in the outbox of [VaultDatabase] while the app is closed or locked. It sees only sealed
 * records and never opens a vault.
 *
 * It follows the rules of `write` in web/src/sync/firebase.js and `receive` in web/src/storage/vault-store.js, so change them
 * together: a change goes up only while the server still has the version that it was made from, and the same vault with the
 * same password. As in the page, the write names the versions of both documents that were checked, and the server refuses it when
 * one of them has changed. Everything else, such as a conflict, stays in the outbox for the app, which can show it to the owner.
 * An account can have several cloud vaults. Each change goes to the place of its own vault, as in web/src/sync/place.js.
 * It downloads nothing.
 */
internal class CloudPush(
    private val context: Context,
    private val http: Call.Factory = cloudClient,
    private val accounts: String = "https://securetoken.googleapis.com",
    private val store: String = "https://firestore.googleapis.com",
    private val project: String = context.getString(R.string.project_id),
) {
    private enum class Answer { SAVED, CONFLICT, OTHER_VAULT, ENDED }

    private val documents = "projects/$project/databases/(default)/documents"
    private var idToken: String? = null

    /** Running it again at any moment is safe: what the server has already is only taken out of the outbox. */
    fun run(stopped: () -> Boolean = { false }): PushResult {
        val account = SyncSession.read(context) ?: if (!SyncSession.isSaved(context)) return PushResult.DONE
            else throw IllegalStateException("the sign-in cannot be opened now")
        val database = VaultDatabase.of(context)
        val cloud = "$project:${account.uid}"
        val left = HashSet<String>()
        // One change of the database for many records. What a run could not note any more is SAVED for the next one.
        val sent = ArrayList<WaitingChange>()
        var noted = SystemClock.elapsedRealtime()
        fun note() {
            if (sent.isNotEmpty()) sent.toList().also { sent.clear(); database.uploaded(cloud, it) }
            noted = SystemClock.elapsedRealtime()
        }
        // Android ends this run, the app is open, or the owner has logged out meanwhile.
        val ended = { stopped() || !account.isSame(SyncSession.read(context)) }
        try {
            for ((profile, id, revision) in database.waiting(cloud)) {
                if (ended()) return PushResult.RETRY
                // The next change of a record needs the one before it, also when this run is cut off.
                // Android can stop this at any moment. Until the upload is noted, another device that goes on from it looks like a conflict.
                if (sent.size >= TOGETHER || SystemClock.elapsedRealtime() - noted >= NOTE_MS || sent.any { it.profile == profile && it.id == id }) note()
                // After a conflict, the later changes of a record do not fit either.
                if (profile in left || "$profile/$id" in left) continue
                val change = database.waitingChange(cloud, profile, id, revision) ?: continue
                val answer = try {
                    signedIn(account) { push(account.uid, change, ended) }
                } catch (_: VaultRefused) {
                    Answer.OTHER_VAULT
                } catch (refusal: CommitRefused) {
                    // The rules refused this one record: it is damaged, or another device was faster. The others can still go.
                    left += "$profile/$id"
                    continue
                }
                when (answer) {
                    Answer.SAVED -> sent += change
                    Answer.CONFLICT -> left += "$profile/$id"
                    Answer.OTHER_VAULT -> left += profile
                    Answer.ENDED -> return PushResult.RETRY
                }
            }
        } catch (refusal: CloudRefusal) {
            return if (refusal.passes) PushResult.RETRY else PushResult.DONE
        } catch (_: IOException) {
            return PushResult.RETRY
        } finally {
            note()
        }
        return PushResult.DONE
    }

    /** The first token of a run is always new. When the server does not take it any more, one more try gets another. */
    private fun <T> signedIn(account: SyncAccount, work: () -> T): T {
        val fresh = idToken == null
        if (fresh) idToken = newToken(account)
        return try {
            work()
        } catch (refusal: CloudRefusal) {
            if (refusal.status != 401 || fresh) throw refusal
            idToken = newToken(account)
            work()
        }
    }

    private fun newToken(account: SyncAccount): String {
        val body = FormBody.Builder().add("grant_type", "refresh_token").add("refresh_token", account.refreshToken).build()
        val answer = try {
            // The key of the Android app in google-services.json. It is public, and only names the project.
            send("$accounts/v1/token", body, "X-Goog-Api-Key" to context.getString(R.string.google_api_key))
        } catch (refusal: CloudRefusal) {
            // The account is gone or blocked, or its password changed. Only a new sign-in in the app helps.
            if (refusal.reason in ENDED) SyncSession.refused(context, account)
            throw refusal
        }
        return json { JSONObject(answer).run {
            if (getString("user_id") != account.uid) throw JSONException("another account")
            getString("id_token")
        } }
    }

    private fun push(uid: String, change: WaitingChange, ended: () -> Boolean): Answer {
        repeat(ATTEMPTS) { attempt ->
            // Another device writes the same record or the header at this moment. Then everything is read again.
            if (attempt > 0) Thread.sleep(200L * attempt)
            compareAndWrite(uid, change, ended)?.let { return it }
        }
        throw IOException("the documents change all the time")
    }

    /** Null when one of the documents has changed since it was read. */
    private fun compareAndWrite(uid: String, change: WaitingChange, ended: () -> Boolean): Answer? {
        val header = "$documents/users/$uid/" + if (change.further) "vaults/${change.header.getString("vaultId")}" else "vault/header"
        val record = "$header/records/${change.id}"
        val read = JSONObject().put("documents", JSONArray(listOf(header, record)))
        val answer = try {
            call("batchGet", read)
        } catch (refusal: CloudRefusal) {
            // The rules refuse the records of a vault that is gone, and a further vault when they do not know that place.
            // That says nothing about the other vaults.
            if (refusal.status == 403) throw VaultRefused()
            throw refusal
        }
        val rows = json { JSONArray(answer) }
        val answers = (0 until rows.length()).map(rows::getJSONObject)
        /** Null when the server says that there is none. Without any answer it must not pass for a missing one. */
        fun found(name: String): JSONObject? {
            answers.firstNotNullOfOrNull { row -> row.optJSONObject("found")?.takeIf { it.optString("name") == name } }?.let { return it }
            if (answers.none { it.optString("missing") == name }) throw IOException("no answer")
            return null
        }
        val vault = found(header) ?: return Answer.OTHER_VAULT
        if (CloudFields(vault).header() != change.header.named(HEADER)) return Answer.OTHER_VAULT
        val saved = found(record)
        if (saved == null) {
            if (change.parent != null) return Answer.CONFLICT
        } else {
            val envelope = CloudFields(saved).envelope() ?: return Answer.CONFLICT // Damaged. The app says so.
            if (envelope == change.envelope.named(ENVELOPE)) return Answer.SAVED // For example when the last answer got lost.
            if (envelope != change.parent?.named(ENVELOPE)) return Answer.CONFLICT
        }
        val writes = json { JSONArray().put(write(record, change.envelope, saved)).put(JSONObject().put("verify", header)
            .put("currentDocument", JSONObject().put("updateTime", vault.getString("updateTime")))) }
        if (ended()) return Answer.ENDED
        try {
            call("commit", JSONObject().put("writes", writes))
        } catch (refusal: CloudRefusal) {
            if (refusal.status == 409 || refusal.kind in CHANGED) return null
            if (refusal.passes || refusal.status == 401) throw refusal
            throw CommitRefused()
        }
        return Answer.SAVED
    }

    private fun write(name: String, envelope: JSONObject, saved: JSONObject?): JSONObject {
        val fields = JSONObject()
        for (field in listOf("version", "revision")) fields.put(field, JSONObject().put("integerValue", envelope.getLong(field).toString()))
        for (field in listOf("nonce", "ciphertext")) fields.put(field, JSONObject().put("bytesValue", standardBase64(envelope.getString(field))))
        val times = if (saved == null) listOf("updatedAt", "createdAt") else listOf("updatedAt")
        return JSONObject().put("update", JSONObject().put("name", name).put("fields", fields))
            .put("updateTransforms", JSONArray(times.map { JSONObject().put("fieldPath", it).put("setToServerValue", "REQUEST_TIME") }))
            .apply {
                if (saved == null) put("currentDocument", JSONObject().put("exists", false))
                else put("updateMask", JSONObject().put("fieldPaths", JSONArray(listOf("version", "revision", "nonce", "ciphertext"))))
                    .put("currentDocument", JSONObject().put("updateTime", saved.getString("updateTime")))
            }
    }

    private fun call(method: String, body: JSONObject) =
        send("$store/v1/$documents:$method", body.toString().toRequestBody(JSON), "Authorization" to "Bearer $idToken")

    private fun send(url: String, body: RequestBody, header: Pair<String, String>): String =
        http.newCall(Request.Builder().url(url).header(header.first, header.second).post(body).build()).execute().use { response ->
            val source = response.body.source()
            if (source.request(MAX_ANSWER + 1)) throw IOException("the answer is too large")
            val text = source.readUtf8()
            if (!response.isSuccessful) throw refusal(response.code, text)
            text
        }

    private fun refusal(status: Int, text: String) = try {
        JSONObject(text).getJSONObject("error").run { CloudRefusal(status, getString("message").substringBefore(' '), optString("status")) }
    } catch (_: JSONException) {
        CloudRefusal(status)
    }

    /** What does not look like an answer of the server comes from something in between, for example the sign-in page of a Wi-Fi. */
    private inline fun <T> json(read: () -> T): T = try { read() } catch (_: JSONException) { throw IOException("not an answer") }

    private class CommitRefused : Exception()
    private class VaultRefused : Exception()

    private companion object {
        const val ATTEMPTS = 3
        const val TOGETHER = 20
        const val NOTE_MS = 2000L
        const val MAX_ANSWER = 512L * 1024
        val JSON = "application/json".toMediaType()
        val ENDED = setOf("TOKEN_EXPIRED", "USER_DISABLED", "USER_NOT_FOUND", "INVALID_REFRESH_TOKEN")
        val CHANGED = setOf("ABORTED", "ALREADY_EXISTS", "FAILED_PRECONDITION", "NOT_FOUND")
        val HEADER = listOf("version", "vaultId", "salt", "nonce", "ciphertext")
        val ENVELOPE = listOf("version", "revision", "nonce", "ciphertext")

        /** Base64 is written in two alphabets, with or without the end. */
        fun plainBase64(text: String) = text.replace('+', '-').replace('/', '_').trimEnd('=')
        fun standardBase64(text: String) = plainBase64(text).replace('-', '+').replace('_', '/').let { it.padEnd((it.length + 3) / 4 * 4, '=') }

        /** The parts that count, as `sameHeader` and `sameEnvelope` in vault-store.js compare them. */
        fun JSONObject.named(names: List<String>): List<String> = names.map { name ->
            get(name).toString().let { if (name in listOf("salt", "nonce", "ciphertext")) plainBase64(it) else it }
        }
    }

    /** A document of Firestore as the app compares it, or null when it does not have the parts of one. */
    private class CloudFields(document: JSONObject) {
        private val fields = document.optJSONObject("fields") ?: JSONObject()
        fun header() = named(HEADER)
        fun envelope() = named(ENVELOPE)

        private fun named(names: List<String>): List<String>? = names.map { name ->
            val value = fields.optJSONObject(name) ?: return null
            // Old vaults hold Base64 as text.
            when {
                value.has("bytesValue") -> plainBase64(value.getString("bytesValue"))
                name in listOf("salt", "nonce", "ciphertext") -> plainBase64(value.optString("stringValue"))
                value.has("integerValue") -> value.getString("integerValue")
                else -> value.optString("stringValue")
            }
        }
    }
}
