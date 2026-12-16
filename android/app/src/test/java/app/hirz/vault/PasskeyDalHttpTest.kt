package app.hirz.vault

import android.content.ComponentName
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import java.io.IOException
import java.net.*
import javax.net.ssl.SSLHandshakeException
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyDalHttpTest {
    private val rp = "example.org"
    private val pkg = "org.example.app"
    private val cert = List(32) { "AB" }.joinToString(":")
    private val valid = """[{
        "relation":["other","delegate_permission/common.get_login_creds"],
        "target":{"namespace":"android_app","package_name":"$pkg",
        "sha256_cert_fingerprints":["00","${cert.lowercase()}","FF"]}
    }]"""
    private val calls = mutableListOf<Request>()

    private fun http(
        now: () -> Long = System::nanoTime,
        proxy: ProxySelector? = null,
        answer: (Request) -> Response,
    ): DalHttp {
        fun stub(client: okhttp3.OkHttpClient) = client.newBuilder().addInterceptor {
            calls.add(it.request())
            answer(it.request())
        }.build()
        return DalHttp(direct = stub(statementClient), google = stub(googleClient), proxySelector = proxy, now = now)
    }

    private fun Request.reply(
        text: String = "[]", status: Int = 200, location: String? = null, type: String = "application/json; charset=utf-8",
    ): Response = Response.Builder().request(this).protocol(Protocol.HTTP_1_1).code(status).message("private")
        .apply { if (location != null) header("Location", location) }
        .body(text.toResponseBody(type.toMediaType())).build()

    private fun failure(client: DalHttp) = assertThrows(CredentialFailure::class.java) {
        verifyPasskeyAppLink(rp, pkg, cert, client)
    }

    @Test fun providerAndAuthHaveNetworkAccessInTheApplicationProcess() {
        val app = RuntimeEnvironment.getApplication()
        val pm = app.packageManager
        val permissions = pm.getPackageInfo(app.packageName, PackageManager.GET_PERMISSIONS).requestedPermissions!!
        assertTrue(android.Manifest.permission.INTERNET in permissions)
        val service = pm.getServiceInfo(ComponentName(app, SiteCredentialService::class.java), PackageManager.MATCH_DISABLED_COMPONENTS)
        val auth = pm.getActivityInfo(ComponentName(app, SiteCredentialAuth::class.java), 0)
        assertEquals(0, service.flags and ServiceInfo.FLAG_ISOLATED_PROCESS)
        // Robolectric may leave the implicit application process unset.
        val process = app.applicationInfo.processName ?: app.packageName
        assertEquals(process, service.processName ?: process)
        assertEquals(process, auth.processName ?: process)
    }

    @Test fun exactRpAndMultipleSignersNeedNoGoogleOrPrivateHeaders() {
        for (client in listOf(statementClient, googleClient)) {
            assertFalse(client.followRedirects)
            assertFalse(client.followSslRedirects)
            assertTrue(client.connectTimeoutMillis in 1..4000)
            assertTrue(client.readTimeoutMillis in 1..5000)
            assertTrue(client.callTimeoutMillis in 1..6000)
        }
        verifyPasskeyAppLink(rp, pkg, cert, http { it.reply("\uFEFF$valid") })
        val request = calls.single()
        assertEquals("GET", request.method)
        assertEquals("https://$rp/.well-known/assetlinks.json", request.url.toString())
        assertEquals(setOf("Accept"), request.headers.names())
        assertEquals("application/json", request.header("Accept"))
    }

    @Test fun redirectsNeverAuthorizeOrRewriteTheRp() {
        for ((location, reason) in listOf(
            "/links" to "REDIRECT",
            "https://www.example.org/links?secret" to "CROSS_HOST_REDIRECT",
            "http://example.org/" to "UNSAFE_REDIRECT",
            "https://example.org:8443/" to "UNSAFE_REDIRECT",
            "https://user@example.org/" to "UNSAFE_REDIRECT",
            null to "UNSAFE_REDIRECT",
        )) for (status in listOf(301, 302, 303, 307, 308)) {
            calls.clear()
            val error = failure(http { it.reply(valid, status, location) })
            assertEquals(PasskeyFailure.ORIGIN_NOT_ALLOWED, error.reason)
            assertEquals(PasskeyFailureDetail.APP_LINK_REDIRECT, error.detail)
            assertEquals("ROOT_${reason}_$status", error.diagnostics?.summary())
            assertEquals(1, calls.size)
        }
    }

    @Test fun malformedOrUnavailableResponsesDoNotGrantAccessOrLeakDetails() {
        ShadowLog.clear()
        for ((expected, answer) in listOf<Pair<String, (Request) -> Response>>(
            "HTTP_403" to { it.reply(valid, 403) },
            "HTTP_503" to { it.reply(valid, 503) },
            "MIME" to { it.reply(valid, type = "text/html") },
            "SIZE" to { it.reply(valid + " ".repeat(262144)) },
            "JSON" to { it.reply("$valid trailing") },
            "JSON" to { it.reply("[{}") },
            "JSON" to { it.reply("[".repeat(80) + "]".repeat(80)) },
            "DNS" to { throw UnknownHostException(rp) },
            "PERMISSION" to { throw SecurityException(pkg) },
            "CONNECT" to { throw ConnectException(rp) },
            "TIMEOUT" to { throw SocketTimeoutException(pkg) },
            "TLS" to { throw SSLHandshakeException(cert) },
            "IO" to { throw IOException(rp) },
        )) {
            val error = failure(http {
                if (it.url.host == rp) answer(it)
                else it.reply("""{"errorCode":["ERROR_CODE_FETCH_ERROR"],"debugString":"$rp $pkg $cert"}""")
            })
            assertEquals(expected, PasskeyFailureDetail.APP_LINK_UNAVAILABLE, error.detail)
            assertEquals("ROOT_$expected / API_FETCH", error.diagnostics?.summary())
        }
        val logs = ShadowLog.getLogsForTag("HirzPasskey")
        assertTrue(logs.any { it.msg == "DAL ROOT_TLS" })
        assertTrue(logs.all { it.throwable == null && it.msg.matches(Regex("DAL [A-Z0-9_]+")) })
    }

    @Test fun googleRedirectAndInvalidResultsAreDistinctFromVerifiedDenial() {
        for ((json, expected) in listOf(
            """{"errorCode":["ERROR_CODE_REDIRECT"],"linked":true}""" to "REDIRECT",
            """{"linked":true,"error":"private"}""" to "ERROR",
            """{"linked":"true"}""" to "RESPONSE",
            """{"errorCode":"private","linked":true}""" to "ERROR",
        )) {
            val error = failure(http { if (it.url.host == rp) it.reply(status = 503) else it.reply(json) })
            assertEquals("ROOT_HTTP_503 / API_$expected", error.diagnostics?.summary())
            if (expected == "REDIRECT") assertEquals(PasskeyFailureDetail.APP_LINK_REDIRECT, error.detail)
        }
        calls.clear()
        val denied = failure(http { it.reply(valid.replace(pkg, "other.app")) })
        assertEquals(PasskeyFailureDetail.APP_LINK_MISSING, denied.detail)
        assertEquals(1, calls.size)
    }

    @Test fun proxyOnlyConnectionsUseTheFixedApiWithTheOriginalIdentity() {
        val proxy = object : ProxySelector() {
            override fun select(uri: URI) = listOf(Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("proxy", 8080)))
            override fun connectFailed(uri: URI, sa: SocketAddress, ioe: IOException) = Unit
        }
        val client = http(proxy = proxy) {
            assertEquals("digitalassetlinks.googleapis.com", it.url.host)
            assertEquals("https://$rp", it.url.queryParameter("source.web.site"))
            assertEquals(pkg, it.url.queryParameter("target.android_app.package_name"))
            assertEquals(cert, it.url.queryParameter("target.android_app.certificate.sha256_fingerprint"))
            it.reply("""{"linked":true}""")
        }
        verifyPasskeyAppLink(rp, pkg, cert, client)
        assertEquals("ROOT_PROXY", client.diagnostics.summary())
        assertEquals(1, calls.size)
    }

    @Test fun includesShareOneDeadlineAndLeaveTimeForGoogle() {
        var ns = 0L
        val client = http(now = { ns }) {
            when (it.url.host) {
                rp -> { ns = 8_000_000_000; it.reply("""[{"include":"https://example.net/list"}]""") }
                "digitalassetlinks.googleapis.com" -> { ns = 15_000_000_000; it.reply("""{"linked":false}""") }
                else -> error("include started after the deadline")
            }
        }
        assertEquals("INCLUDE_TIMEOUT / API_TIMEOUT", failure(client).diagnostics?.summary())
        assertEquals(2, calls.size)
    }

    @Test fun tenthNestedIncludeWorksButEleventhIsNeverFetched() {
        for (count in listOf(10, 11)) {
            calls.clear()
            val client = http {
                val i = calls.size - 1
                if (i == count) it.reply(valid) else it.reply("""[{"include":"https://example.net/$i"}]""")
            }
            assertEquals(if (count == 10) AppLinkStatus.LINKED else AppLinkStatus.UNAVAILABLE,
                client.statements(rp, pkg, cert))
            assertEquals(11, calls.size)
            if (count == 11) assertEquals("INCLUDE_LIMIT", client.diagnostics.summary())
        }
    }

    @Test fun invalidIncludesNeverReachTheNetwork() {
        val client = http { it.reply("""[
            {"include":"https://127.0.0.1/private"},
            {"include":"http://example.net/plain"},
            {"include":"https://user@example.net/links"},
            {"include":"https://example.net:1234/"},
            {"include":"https://example.net/path#secret"},
            {"include":null}
        ]""") }
        assertEquals(AppLinkStatus.UNAVAILABLE, client.statements(rp, pkg, cert))
        assertEquals("INCLUDE_BAD_URL", client.diagnostics.summary())
        assertEquals(1, calls.size)
    }

    @Test fun aFailedIncludeDoesNotHideAValidSiblingAndCyclesAreNotRefetched() {
        val client = http {
            when (it.url.encodedPath) {
                "/.well-known/assetlinks.json" -> it.reply("""[
                    {"include":"https://example.net/a"},
                    {"include":"https://example.net/b"},
                    {"include":"https://example.net/b"}
                ]""")
                "/a" -> it.reply(valid, 302, "/private")
                "/b" -> it.reply("""[{"include":"https://$rp/.well-known/assetlinks.json"},{"include":"https://example.net/c"}]""")
                "/c" -> it.reply(valid)
                else -> error("untrusted redirect")
            }
        }
        verifyPasskeyAppLink(rp, pkg, cert, client)
        assertEquals("INCLUDE_REDIRECT_302", client.diagnostics.summary())
        assertEquals(4, calls.size)
    }
}
