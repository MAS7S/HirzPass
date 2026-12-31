package app.hirz.vault

import android.content.Context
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

/** An answer of the server that is not a success. It holds nothing of the answer but the status and the name of the problem. */
internal class CloudRefusal(val status: Int, val reason: String = "") : IOException("the server answered $status") {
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
 * same password. The check and the write are one transaction of Firestore. Everything else, such as a conflict, stays in the
 * outbox for the app, which can show it to the owner. It downloads nothing.
 */
internal class CloudPush(
    private val context: Context,
    private val http: Call.Factory = cloudClient,
    private val accounts: String = "https://securetoken.googleapis.com",
    private val store: String = "https://firestore.googleapis.com",
    private val project: String = context.getString(R.string.project_id),
) {
    private enum class Answer { SAVED, CONFLICT, OTHER_VAULT }

    private val documents = "projects/$project/databases/(default)/documents"
    private var idToken: String? = null

    /** Running it again at any moment is safe: what the server has already is only taken out of the outbox. */
    fun run(stopped: () -> Boolean = { false }): PushResult {
        val account = SyncSession.read(context) ?: return PushResult.DONE
        val database = VaultDatabase.of(context)
        val cloud = "$project:${account.uid}"
        val left = HashSet<String>()
        try {
            for ((profile, id, revision) in database.waiting(cloud)) {
                // Android ends this run, or the owner has logged out meanwhile.
                if (stopped() || !account.isSame(SyncSession.read(context))) return PushResult.RETRY
                // After a conflict, the later changes of a record do not fit either.
                if (profile in left || "$profile/$id" in left) continue
                val change = database.waitingChange(cloud, profile, id, revision) ?: continue
                val answer = try {
                    signedIn(account) { push(account.uid, change) }
                } catch (refusal: CommitRefused) {
                    // This one record was refused, for example because it is damaged. The others can still go.
                    left += "$profile/$id"
                    continue
                }
                when (answer) {
                    Answer.SAVED -> database.uploaded(cloud, change)
                    Answer.CONFLICT -> left += "$profile/$id"
                    Answer.OTHER_VAULT -> left += profile
                }
            }
        } catch (refusal: CloudRefusal) {
            return if (refusal.passes || refusal.status == 409) PushResult.RETRY else PushResult.DONE
        } catch (_: IOException) {
            return PushResult.RETRY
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

    private fun push(uid: String, change: WaitingChange): Answer {
        for (attempt in 1..ATTEMPTS) {
            try {
                return transaction(uid, change)
            } catch (refusal: CloudRefusal) {
                // Another device writes the same record or the header at this moment. Then everything is read again.
                if (refusal.status != 409 || attempt == ATTEMPTS) throw refusal
                Thread.sleep(200L * attempt)
            }
        }
        throw IllegalStateException()
    }

    private fun transaction(uid: String, change: WaitingChange): Answer {
        val header = "$documents/users/$uid/vault/header"
        val record = "$header/records/${change.id}"
        val rows = json { JSONArray(call("batchGet", JSONObject().put("documents", JSONArray(listOf(header, record)))
            .put("newTransaction", JSONObject().put("readWrite", JSONObject())))) }
        val answers = (0 until rows.length()).map(rows::getJSONObject)
        val transaction = answers.firstNotNullOfOrNull { it.optString("transaction").ifEmpty { null } } ?: throw IOException("no transaction")
        /** Null when the server says that there is none. Without any answer it must not pass for a missing one. */
        fun found(name: String): JSONObject? {
            answers.firstNotNullOfOrNull { row -> row.optJSONObject("found")?.takeIf { it.optString("name") == name } }?.let { return it }
            if (answers.none { it.optString("missing") == name }) throw IOException("no answer")
            return null
        }
        val saved = found(record)
        val answer = when {
            found(header)?.let { CloudFields(it).header() } != change.header.named(HEADER) -> Answer.OTHER_VAULT
            saved == null -> if (change.parent == null) null else Answer.CONFLICT
            else -> when (CloudFields(saved).envelope()) {
                change.envelope.named(ENVELOPE) -> Answer.SAVED // For example when the last answer got lost.
                change.parent?.named(ENVELOPE) -> null
                else -> Answer.CONFLICT
            }
        }
        if (answer != null) {
            // Otherwise the server would keep both documents locked for a while.
            try { call("rollback", JSONObject().put("transaction", transaction)) } catch (_: IOException) { /* It ends by itself. */ }
            return answer
        }
        try {
            call("commit", JSONObject().put("transaction", transaction).put("writes", JSONArray().put(write(record, change.envelope, saved))))
        } catch (refusal: CloudRefusal) {
            if (refusal.passes || refusal.status == 401 || refusal.status == 409) throw refusal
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
            if (!response.isSuccessful) throw CloudRefusal(response.code, problem(text))
            text
        }

    /** Such as TOKEN_EXPIRED. */
    private fun problem(text: String): String = try {
        JSONObject(text).getJSONObject("error").getString("message").substringBefore(' ')
    } catch (_: JSONException) {
        ""
    }

    /** What does not look like an answer of the server comes from something in between, for example the sign-in page of a Wi-Fi. */
    private inline fun <T> json(read: () -> T): T = try { read() } catch (_: JSONException) { throw IOException("not an answer") }

    private class CommitRefused : Exception()

    private companion object {
        const val ATTEMPTS = 3
        const val MAX_ANSWER = 512L * 1024
        val JSON = "application/json".toMediaType()
        val ENDED = setOf("TOKEN_EXPIRED", "USER_DISABLED", "USER_NOT_FOUND", "INVALID_REFRESH_TOKEN")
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
