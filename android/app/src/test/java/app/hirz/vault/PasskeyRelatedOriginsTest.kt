package app.hirz.vault

import java.net.UnknownHostException
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyRelatedOriginsTest {
    private val rp = "example.com"
    private val other = "https://login.example.de"
    private val list = """{"origins":["https://example.com","$other"]}"""
    private val calls = mutableListOf<Request>()

    private fun http(answer: (Request) -> Response) = DalHttp(proxySelector = null, direct = statementClient.newBuilder().addInterceptor {
        calls.add(it.request())
        answer(it.request())
    }.build(), google = googleClient.newBuilder().addInterceptor { error("Google is not asked about websites") }.build())

    private fun Request.reply(text: String = list, status: Int = 200, location: String? = null, type: String = "application/json") =
        Response.Builder().request(this).protocol(Protocol.HTTP_1_1).code(status).message("private")
            .apply { if (location != null) header("Location", location) }.body(text.toResponseBody(type.toMediaType())).build()

    private fun origin(web: String, client: DalHttp) = passkeyOrigin(web, rp,
        { error("a website has no signature") }, { error("a website is not linked like an app") }, { verifyRelatedOrigin(rp, it, client) })

    private fun refused(web: String = other, client: DalHttp): String? {
        val error = assertThrows(CredentialFailure::class.java) { origin(web, client) }
        assertEquals(PasskeyFailure.ORIGIN_NOT_ALLOWED, error.reason)
        assertEquals(PasskeyFailureDetail.WEB_ORIGIN_MISMATCH, error.detail)
        return error.diagnostics?.summary()
    }

    @Test fun aWebsiteOnTheListOfTheRpMayUseItsPasskeys() {
        assertEquals(other, origin(other, http { it.reply() }))
        val request = calls.single()
        assertEquals("GET", request.method)
        assertEquals("https://example.com/.well-known/webauthn", request.url.toString())
        assertEquals("nothing about the owner or the other website", setOf("Accept"), request.headers.names())
    }

    /** The browser extension is tested with the same lists, in tests/extension-security.test.mjs. */
    @Test fun theSharedListsGiveTheSameAnswersAsTheExtension() {
        val rows = JSONArray(javaClass.getResource("/related-origins.json")!!.readText()).objects()
        assertTrue(rows.any { it.getBoolean("allowed") } && rows.size > 20)
        for (row in rows) {
            val client = http { it.reply(row.getString("body"), row.optInt("status", 200), type = row.optString("type", "application/json")) }
            assertEquals(row.getString("case"), row.getBoolean("allowed"), runCatching { origin(row.getString("origin"), client) }.isSuccess)
        }
    }

    @Test fun theOwnWebsitesAskNobody() {
        for (own in listOf("https://example.com", "https://login.example.com:8443")) assertEquals(own, origin(own, http { error("asked") }))
    }

    @Test fun aWebsiteThatIsNotListedIsRefused() {
        for (web in listOf("https://example.de", "https://evil.login.example.de", "https://login.example.de:8443", "https://login.example.de.evil.org",
            "https://notexample.com", "https://example.com.evil.org")) assertEquals("", refused(web, http { it.reply() }))
        calls.clear()
        for (web in listOf("http://login.example.de", "https://user@login.example.de", "https://login.example.de/path", "https://login.example.de?a")) {
            refused(web, http { error("asked about a broken origin") })
        }
        assertEquals(0, calls.size)
    }

    @Test fun aBrokenOrMissingListAllowsNobody() {
        for ((expected, answer) in listOf<Pair<String, (Request) -> Response>>(
            "RELATED_HTTP_404" to { it.reply(status = 404) },
            "RELATED_MIME" to { it.reply(type = "text/html") },
            "RELATED_SIZE" to { it.reply(list + " ".repeat(262144)) },
            "RELATED_JSON" to { it.reply("$list trailing") },
            "RELATED_JSON" to { it.reply("""["$other"]""") },
            "RELATED_DNS" to { throw UnknownHostException(rp) },
            "" to { it.reply("{}") },
            "" to { it.reply("""{"origins":"$other"}""") },
            "" to { it.reply("""{"origins":null}""") },
            "" to { it.reply("""{"origins":["$other",1]}""") },
        )) assertEquals(expected, refused(client = http(answer)))
    }

    @Test fun theListMayMoveButOnlyToPublicHttps() {
        assertEquals(other, origin(other, http { if (it.url.host == rp) it.reply(status = 301, location = "https://www.example.com/list") else it.reply() }))
        for (location in listOf("http://www.example.com/list", "https://127.0.0.1/list", "https://localhost/list", "https://www.example.com:8443/list",
            "https://user@www.example.com/list", null)) {
            calls.clear()
            refused(client = http { it.reply(status = 302, location = location) })
            assertEquals(1, calls.size)
        }
        calls.clear()
        refused(client = http { it.reply(status = 302, location = "/again") })
        assertEquals("no endless circle", 4, calls.size)
    }

    @Test fun onlyFiveNamesCount() {
        fun allowed(web: String, vararg origins: String) = listsOrigin(JSONArray(origins.toList()), web)
        val five = Array(5) { "https://name$it.com" }
        assertTrue(allowed("https://name4.com", *five))
        assertFalse(allowed("https://name5.com", *five, "https://name5.com"))
        assertTrue("the same name in another country", allowed("https://name0.co.uk", *five, "https://name5.com", "https://name0.co.uk"))
        assertTrue("what is no website does not count", allowed(other, "nonsense", "https://com", "https://127.0.0.1", *five.copyOf(4).requireNoNulls(), other))
        assertFalse(allowed("http://login.example.de", "http://login.example.de"))
    }
}
