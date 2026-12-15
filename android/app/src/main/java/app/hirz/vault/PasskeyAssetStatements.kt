package app.hirz.vault

import com.google.common.net.InternetDomainName
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONException

private const val MAX_DOCUMENT_BYTES = 256L * 1024
private const val MAX_DOCUMENTS = 4

private val statementClient = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY)
    .dns(Dns { hostname ->
        Dns.SYSTEM.lookup(hostname).filter(::isPublicStatementAddress).ifEmpty {
            throw UnknownHostException("No public address for DAL host")
        }
    })
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .callTimeout(5, TimeUnit.SECONDS)
    .build()

internal fun isPublicStatementAddress(address: InetAddress): Boolean {
    if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
        address.isSiteLocalAddress || address.isMulticastAddress) return false
    val bytes = address.address
    val first = bytes[0].toInt() and 255
    val second = bytes[1].toInt() and 255
    val third = bytes[2].toInt() and 255
    return when (bytes.size) {
        4 -> first in 1..223 &&
            !(first == 100 && second in 64..127) &&
            !(first == 192 && (second == 0 && third in setOf(0, 2) || second == 88 && third == 99)) &&
            !(first == 198 && (second in 18..19 || second == 51 && third == 100)) &&
            !(first == 203 && second == 0 && third == 113)
        16 -> first in 0x20..0x3f &&
            !(first == 0x20 && second == 2) && // 6to4 can tunnel to private IPv4 destinations.
            !(first == 0x20 && second == 1 && (third <= 1 ||
                third == 0x0d && (bytes[3].toInt() and 255) == 0xb8))
        else -> false
    }
}

private fun isStatementUrl(url: HttpUrl): Boolean =
    url.isHttps && url.port == 443 && url.username.isEmpty() && url.password.isEmpty() &&
        url.fragment == null && InternetDomainName.isValid(url.host) &&
        InternetDomainName.from(url.host).isUnderPublicSuffix

internal fun statementRedirect(current: HttpUrl, location: String?): HttpUrl? {
    val next = location?.let(current::resolve) ?: return null
    return next.takeIf { isStatementUrl(it) && it.host == current.host && it.port == current.port }
}

private fun readStatementDocument(url: HttpUrl, deadline: Long): JSONArray? {
    var current = url
    repeat(4) {
        if (System.nanoTime() >= deadline) return null
        // A proxy resolves hosts itself, so proxy-only networks continue through the Google API.
        if (ProxySelector.getDefault()?.select(current.toUri())?.none { it == Proxy.NO_PROXY } == true) return null
        val request = Request.Builder().url(current)
            .header("Accept", "application/json")
            .header("User-Agent", "Mozilla/5.0 (Linux; Android) HirzPass/0.2")
            .build()
        val call = statementClient.newCall(request)
        call.timeout().deadlineNanoTime(deadline)
        try {
            call.execute().use { response ->
                if (response.code in listOf(301, 302, 303, 307, 308)) {
                    current = statementRedirect(current, response.header("Location")) ?: return null
                    return@use
                }
                val body = response.body
                val contentType = body.contentType()
                if (response.code != 200 || contentType?.type != "application" || contentType.subtype != "json") return null
                val source = body.source()
                if (source.request(MAX_DOCUMENT_BYTES + 1)) return null
                return JSONArray(source.readUtf8())
            }
        } catch (_: IOException) {
            return null
        } catch (_: JSONException) {
            return null
        }
    }
    return null
}

internal fun checkPasskeyStatementList(rp: String, packageName: String, fingerprint: String): AppLinkStatus {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    return checkPasskeyStatementList(rp, packageName, fingerprint) { readStatementDocument(it, deadline) }
}

internal fun checkPasskeyStatementList(
    rp: String,
    packageName: String,
    fingerprint: String,
    read: (HttpUrl) -> JSONArray?,
): AppLinkStatus {
    val root = HttpUrl.Builder().scheme("https").host(rp).encodedPath("/.well-known/assetlinks.json").build()
    val pending = ArrayDeque(listOf(root))
    val visited = mutableSetOf<HttpUrl>()
    var incomplete = false
    while (pending.isNotEmpty()) {
        val url = pending.removeFirst()
        if (url in visited) continue
        if (visited.size == MAX_DOCUMENTS) return AppLinkStatus.UNAVAILABLE
        visited.add(url)
        val entries = if (isStatementUrl(url)) read(url) else null
        if (entries == null) {
            incomplete = true
            continue
        }
        for (entry in entries.objects()) {
            if (entry.has("include")) {
                val included = entry.optString("include").toHttpUrlOrNull()
                if (included == null || !isStatementUrl(included)) incomplete = true
                else pending.addLast(included)
                continue
            }
            val target = entry.optJSONObject("target") ?: continue
            if (target.optString("namespace") != "android_app" || target.optString("package_name") != packageName) continue
            val relations = entry.optJSONArray("relation") ?: continue
            val fingerprints = target.optJSONArray("sha256_cert_fingerprints") ?: continue
            if ((0 until relations.length()).any { relations.optString(it) in PASSKEY_APP_LINK_RELATIONS } &&
                (0 until fingerprints.length()).any {
                    val candidate = fingerprints.optString(it).trim()
                    candidate.equals(fingerprint, ignoreCase = true) ||
                        (candidate.length == 64 && candidate.equals(fingerprint.replace(":", ""), ignoreCase = true))
                }) {
                return AppLinkStatus.LINKED
            }
        }
    }
    return if (incomplete) AppLinkStatus.UNAVAILABLE else AppLinkStatus.NOT_LINKED
}
