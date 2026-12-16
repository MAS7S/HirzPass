package app.hirz.vault

import com.google.common.net.InternetDomainName
import java.net.InetAddress
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONException

// Google DAL permits ten include statements across the complete tree.
private const val MAX_INCLUDES = 10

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

internal fun isStatementUrl(url: HttpUrl): Boolean =
    url.isHttps && url.port == 443 && url.username.isEmpty() && url.password.isEmpty() &&
        url.fragment == null && InternetDomainName.isValid(url.host) &&
        InternetDomainName.from(url.host).isUnderPublicSuffix

internal fun checkPasskeyStatementList(
    rp: String,
    packageName: String,
    fingerprint: String,
    diagnostics: DalDiagnostics = DalDiagnostics(),
    read: (HttpUrl) -> JSONArray?,
): AppLinkStatus {
    val root = HttpUrl.Builder().scheme("https").host(rp).encodedPath("/.well-known/assetlinks.json").build()
    val pending = ArrayDeque(listOf(root))
    val seen = mutableSetOf(root)
    var includes = 0
    var incomplete = false
    while (pending.isNotEmpty()) {
        val url = pending.removeFirst()
        val entries = if (isStatementUrl(url)) read(url) else null
        if (entries == null) {
            incomplete = true
            continue
        }
        for (entry in entries.objects()) {
            if (entry.has("include")) {
                if (++includes > MAX_INCLUDES) {
                    if (includes == MAX_INCLUDES + 1) diagnostics.report(DalIssue(DalSource.INCLUDE, DalProblem.LIMIT))
                    incomplete = true
                    continue
                }
                val included = entry.optString("include").toHttpUrlOrNull()
                if (included == null || !isStatementUrl(included)) {
                    diagnostics.report(DalIssue(DalSource.INCLUDE, DalProblem.BAD_URL))
                    incomplete = true
                } else if (seen.add(included)) pending.addLast(included)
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

internal fun DalHttp.statements(rp: String, packageName: String, fingerprint: String): AppLinkStatus {
    var root = true
    return checkPasskeyStatementList(rp, packageName, fingerprint, diagnostics) { url ->
        val source = if (root) DalSource.ROOT else DalSource.INCLUDE
        root = false
        val text = read(url, source) ?: return@checkPasskeyStatementList null
        try {
            JSONArray(text)
        } catch (_: JSONException) {
            diagnostics.report(DalIssue(source, DalProblem.JSON))
            null
        }
    }
}
