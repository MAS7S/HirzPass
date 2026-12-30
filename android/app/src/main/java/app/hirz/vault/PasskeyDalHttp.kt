package app.hirz.vault

import android.util.JsonReader
import android.util.JsonToken
import java.io.IOException
import java.io.InterruptedIOException
import java.io.StringReader
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.Proxy
import java.net.ProxySelector
import java.net.UnknownHostException
import java.nio.charset.CharacterCodingException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request

internal enum class DalSource { ROOT, INCLUDE, API, RELATED }
internal enum class DalProblem {
    REDIRECT, CROSS_HOST_REDIRECT, UNSAFE_REDIRECT, HTTP, MIME, SIZE, JSON, BAD_URL, LIMIT,
    DNS, PRIVATE_ADDRESS, PROXY, PERMISSION, CONNECT, TIMEOUT, TLS, IO,
    FETCH, RESPONSE, ERROR,
}

// Only enumerated categories and HTTP status codes may leave the resolver.
// Never forward URLs, caller identities, response text, debugString or exception messages.
internal data class DalIssue(val source: DalSource, val problem: DalProblem, val status: Int? = null) {
    val code get() = "${source}_$problem" + (status?.let { "_$it" } ?: "")
}

internal class DalDiagnostics {
    private var first: DalIssue? = null
    private var api: DalIssue? = null

    fun report(issue: DalIssue) {
        if (first == null) first = issue
        if (issue.source == DalSource.API && api == null) api = issue
        passkeyTrace("DAL", issue.code)
    }

    /** Whether another try can help, because the answer never arrived. */
    val offline get() = listOfNotNull(first, api).any {
        it.problem in setOf(DalProblem.DNS, DalProblem.CONNECT, DalProblem.TIMEOUT, DalProblem.TLS, DalProblem.IO)
    }

    fun summary() = listOfNotNull(first, api).distinct().joinToString(" / ") { it.code }
}

private class NonPublicAddress : UnknownHostException()
private const val MAX_DOCUMENT_BYTES = 256L * 1024
internal val googleClient = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .connectTimeout(4, TimeUnit.SECONDS)
    .readTimeout(5, TimeUnit.SECONDS)
    .callTimeout(6, TimeUnit.SECONDS)
    .build()

// Filter the DNS answers used by the socket itself. Only the fixed Google
// endpoint can use a system proxy, which resolves destination hosts remotely.
internal val statementClient = googleClient.newBuilder()
    .proxy(Proxy.NO_PROXY)
    .dns(Dns { name -> Dns.SYSTEM.lookup(name).filter(::isPublicStatementAddress).ifEmpty {
        throw NonPublicAddress()
    } })
    .build()

private fun redirectProblem(url: HttpUrl, location: String?): DalProblem {
    val next = location?.let(url::resolve) ?: return DalProblem.UNSAFE_REDIRECT
    return when {
        !next.isHttps || next.port != 443 || next.username.isNotEmpty() || next.password.isNotEmpty() ||
            next.fragment != null -> DalProblem.UNSAFE_REDIRECT
        next.host != url.host -> DalProblem.CROSS_HOST_REDIRECT
        else -> DalProblem.REDIRECT
    }
}

internal class DalHttp(
    val diagnostics: DalDiagnostics = DalDiagnostics(),
    private val direct: OkHttpClient = statementClient,
    private val google: OkHttpClient = googleClient,
    private val proxySelector: ProxySelector? = ProxySelector.getDefault(),
    private val now: () -> Long = System::nanoTime,
) {
    // One budget across the entire include tree, with time reserved for the
    // two exact-RP API checks. A slow include cannot restart either budget.
    private val start = now()
    private val directEnd = start + TimeUnit.SECONDS.toNanos(8)
    private val end = start + TimeUnit.SECONDS.toNanos(15)

    /** [redirects] counts only for the list of related websites. No other document may move. */
    fun read(url: HttpUrl, source: DalSource, redirects: Int = 3): String? {
        fun failed(problem: DalProblem, status: Int? = null): String? {
            diagnostics.report(DalIssue(source, problem, status))
            return null
        }
        val api = source == DalSource.API
        if (api) require(url.isHttps && url.host == "digitalassetlinks.googleapis.com" && url.port == 443)
        else require(isStatementUrl(url))
        return try {
            if (!api && proxySelector?.select(url.toUri())?.none { it == Proxy.NO_PROXY } == true) {
                return failed(DalProblem.PROXY)
            }
            val remaining = (if (api) end else directEnd) - now()
            if (remaining <= 0) return failed(DalProblem.TIMEOUT)
            // OkHttp supplies Host, its standard User-Agent and transparent gzip.
            val request = Request.Builder().url(url).header("Accept", "application/json").build()
            val call = (if (api) google else direct).newCall(request)
            call.timeout().timeout(minOf(remaining, TimeUnit.SECONDS.toNanos(if (api) 4L else 6L)), TimeUnit.NANOSECONDS)
            call.execute().use { response ->
                // DAL requires HTTP 200 at the declared URL. Even a same-host
                // redirect is not an include statement or proof of delegation.
                if (response.isRedirect) {
                    if (source == DalSource.RELATED && redirects > 0) {
                        // WebAuthn follows redirects here, but only over HTTPS. The next address passes every check again.
                        val next = response.header("Location")?.let(url::resolve)
                        if (next != null && isStatementUrl(next)) return read(next, source, redirects - 1)
                    }
                    failed(redirectProblem(url, response.header("Location")), response.code)
                    if (source == DalSource.ROOT) throw CredentialFailure(PasskeyFailure.ORIGIN_NOT_ALLOWED,
                        PasskeyFailureDetail.APP_LINK_REDIRECT, diagnostics)
                    return null
                }
                if (response.code != 200) return failed(DalProblem.HTTP, response.code)
                val body = response.body
                val mime = body.contentType()
                if (mime?.type != "application" || mime.subtype != "json") return failed(DalProblem.MIME)
                val stream = body.source()
                if (body.contentLength() > MAX_DOCUMENT_BYTES || stream.request(MAX_DOCUMENT_BYTES + 1)) {
                    return failed(DalProblem.SIZE)
                }
                val text = stream.readByteArray().decodeToString(throwOnInvalidSequence = true).removePrefix("\uFEFF")
                // Android org.json alone accepts trailing content and non-JSON syntax.
                if (!isDalJson(text, api || source == DalSource.RELATED)) return failed(DalProblem.JSON)
                text
            }
        } catch (_: SecurityException) {
            failed(DalProblem.PERMISSION)
        } catch (e: IOException) {
            failed(when (e) {
                is NonPublicAddress -> DalProblem.PRIVATE_ADDRESS
                is UnknownHostException -> DalProblem.DNS
                is SSLException -> DalProblem.TLS
                is InterruptedIOException -> DalProblem.TIMEOUT
                is ConnectException, is NoRouteToHostException -> DalProblem.CONNECT
                is CharacterCodingException -> DalProblem.JSON
                else -> DalProblem.IO
            })
        }
    }
}

private fun isDalJson(text: String, isObject: Boolean): Boolean = try {
    JsonReader(StringReader(text)).use { reader ->
        val expected = if (isObject) JsonToken.BEGIN_OBJECT else JsonToken.BEGIN_ARRAY
        if (reader.peek() != expected) return false
        // Bound nesting before handing untrusted input to the recursive org.json parser.
        var depth = 0
        do {
            when (reader.peek()) {
                JsonToken.BEGIN_ARRAY -> { reader.beginArray(); depth++ }
                JsonToken.BEGIN_OBJECT -> { reader.beginObject(); depth++ }
                JsonToken.END_ARRAY -> { reader.endArray(); depth-- }
                JsonToken.END_OBJECT -> { reader.endObject(); depth-- }
                JsonToken.NAME -> reader.nextName()
                JsonToken.END_DOCUMENT -> return false
                else -> reader.skipValue()
            }
            if (depth > 32) return false
        } while (depth > 0)
        reader.peek() == JsonToken.END_DOCUMENT
    }
} catch (_: IOException) {
    false
} catch (_: IllegalStateException) {
    false
}
