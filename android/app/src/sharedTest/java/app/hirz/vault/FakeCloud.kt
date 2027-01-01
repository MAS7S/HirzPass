package app.hirz.vault

import java.io.IOException
import okhttp3.FormBody
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject

/**
 * The parts of Firebase that CloudPush asks, in memory. It holds documents as Firestore answers them and refuses what the
 * rules refuse. tests/firestore.rules.test.mjs sends the same requests to the emulator with the real rules.
 */
internal class FakeCloud(private val uid: String = "alice") : Interceptor {
    private val user = "projects/hirz-bd58e/databases/(default)/documents/users/$uid"
    private val root = "$user/vault/header"
    val documents = sortedMapOf<String, JSONObject>()
    /** The name of every request, in order. */
    val asked = mutableListOf<String>()
    val requests = mutableListOf<Request>()
    val bodies = mutableListOf<String>()
    /** Runs before the answer to a request and can answer instead: a status with a body, or an exception. */
    var before: (String) -> Pair<Int, String>? = { null }
    /** Runs when the server has done its work, before the phone hears of it. */
    var after: (String) -> Unit = {}
    private var time = 0
    private var tokens = 0

    val client = OkHttpClient.Builder().addInterceptor(this).build()

    /** The place of a cloud vault: the first one of the account, or a further one with this id. */
    fun place(vaultId: String? = null) = if (vaultId == null) root else "$user/vaults/$vaultId"

    /** Old vaults hold Base64 as [text]. */
    fun header(header: JSONObject, text: Boolean = false, further: Boolean = false) = put(if (further) place(header.getString("vaultId")) else root, JSONObject().apply {
        put("version", number(header.getLong("version")))
        put("vaultId", JSONObject().put("stringValue", header.getString("vaultId")))
        for (name in listOf("salt", "nonce", "ciphertext")) {
            put(name, if (text) JSONObject().put("stringValue", header.getString(name)) else bytes(header.getString(name)))
        }
    })

    fun record(id: String, envelope: JSONObject) = put("$root/records/$id", JSONObject().apply {
        for (name in listOf("version", "revision")) put(name, number(envelope.getLong(name)))
        for (name in listOf("nonce", "ciphertext")) put(name, bytes(envelope.getString(name)))
    })

    fun revision(id: String): Long? = documents["$root/records/$id"]?.getJSONObject("fields")?.getJSONObject("revision")?.getString("integerValue")?.toLong()
    fun ciphertext(id: String): String? = documents["$root/records/$id"]?.getJSONObject("fields")?.getJSONObject("ciphertext")?.getString("bytesValue")
    fun count(name: String) = asked.count { it == name }

    private fun number(value: Long) = JSONObject().put("integerValue", value.toString())
    private fun bytes(text: String) = JSONObject().put("bytesValue", text.replace('-', '+').replace('_', '/').let { it.padEnd((it.length + 3) / 4 * 4, '=') })
    private fun put(name: String, fields: JSONObject) {
        documents[name] = JSONObject().put("name", name).put("fields", fields).put("updateTime", "2026-12-31T00:00:00.%06dZ".format(++time))
    }

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val body = Buffer().also { request.body!!.writeTo(it) }.readUtf8()
        val name = request.url.pathSegments.last().substringAfterLast(':')
        requests += request
        asked += name
        bodies += body
        val (status, text) = before(name) ?: answer(name, request, body)
        after(name)
        return Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status).message("fake")
            .body(text.toResponseBody("application/json".toMediaType())).build()
    }

    private fun answer(name: String, request: Request, body: String): Pair<Int, String> {
        if (name == "token") {
            val form = request.body as FormBody
            check(form.value(0) == "refresh_token" && request.header("X-Goog-Api-Key")!!.isNotEmpty())
            return 200 to JSONObject().put("id_token", "token${++tokens}").put("user_id", uid).toString()
        }
        if (request.header("Authorization") != "Bearer token$tokens") return problem(401, "UNAUTHENTICATED")
        val asked = JSONObject(body)
        return when (name) {
            "batchGet" -> {
                val names = asked.getJSONArray("documents").let { all -> List(all.length(), all::getString) }
                // The rules show the records of a vault only while its header is there.
                if (names.any { "/records/" in it && it.substringBefore("/records/") !in documents }) return problem(403, "PERMISSION_DENIED")
                // Firestore answers in any order.
                200 to JSONArray(names.reversed().map { each ->
                    documents[each]?.let { JSONObject().put("found", it) } ?: JSONObject().put("missing", each)
                }).toString()
            }
            "commit" -> commit(asked)
            else -> throw IOException("unknown request $name")
        }
    }

    private fun commit(asked: JSONObject): Pair<Int, String> {
        val writes = asked.getJSONArray("writes").let { all -> List(all.length(), all::getJSONObject) }
        val names = writes.map { it.optJSONObject("update")?.getString("name") ?: it.getString("verify") }
        for ((write, name) in writes.zip(names)) {
            val (saved, expected) = documents[name] to write.getJSONObject("currentDocument")
            if (!expected.has("updateTime")) { if (saved != null) return problem(409, "ALREADY_EXISTS") }
            else if (saved?.getString("updateTime") != expected.getString("updateTime")) return problem(400, "FAILED_PRECONDITION")
        }
        check(names == listOf(names[0], names[0].substringBefore("/records/")))
        val name = names[0]
        val fields = writes[0].getJSONObject("update").getJSONObject("fields")
        val saved = documents[name]
        val revision = fields.getJSONObject("revision").getString("integerValue").toLong()
        val expected = (saved?.getJSONObject("fields")?.getJSONObject("revision")?.getString("integerValue")?.toLong() ?: 0) + 1
        if (revision != expected) return problem(403, "PERMISSION_DENIED")
        put(name, fields)
        return 200 to "{}"
    }

    fun problem(status: Int, name: String) = status to JSONObject().put("error", JSONObject().put("code", status).put("message", name).put("status", name)).toString()
}
