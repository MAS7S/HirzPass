package app.hirz.vault

import com.google.common.net.InternetDomainName
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject

// WebAuthn asks for at least five names. Chrome allows the same number.
private const val MAX_LABELS = 5

/** The "example" of login.example.co.uk. A list may name the same company under any number of countries. */
private fun HttpUrl.registrableLabel(): String? = runCatching { InternetDomainName.from(host).topPrivateDomain().parts().first() }.getOrNull()

/** https://www.w3.org/TR/webauthn-3/#sctn-validating-relation-origin */
internal fun listsOrigin(origins: JSONArray, origin: String): Boolean {
    val caller = origin.toHttpUrlOrNull()?.takeIf { it.isHttps } ?: return false
    if ((0 until origins.length()).any { origins.opt(it) !is String }) return false
    val seen = mutableSetOf<String>()
    for (i in 0 until origins.length()) {
        val url = origins.getString(i).toHttpUrlOrNull() ?: continue
        val label = url.registrableLabel() ?: continue
        if (label !in seen && seen.size >= MAX_LABELS) continue
        if (url.scheme == caller.scheme && url.host == caller.host && url.port == caller.port) return true
        seen.add(label)
    }
    return false
}

/** One company can use one passkey on several websites. [rp] lists them itself, and without a clear answer nobody is allowed. */
internal fun verifyRelatedOrigin(rp: String, origin: String, http: DalHttp = DalHttp()) {
    val list = HttpUrl.Builder().scheme("https").host(rp).encodedPath("/.well-known/webauthn").build()
    val origins = http.read(list, DalSource.RELATED)?.let { runCatching { JSONObject(it).getJSONArray("origins") }.getOrNull() }
    if (origins == null || !listsOrigin(origins, origin)) {
        throw CredentialFailure(PasskeyFailure.ORIGIN_NOT_ALLOWED, PasskeyFailureDetail.WEB_ORIGIN_MISMATCH, http.diagnostics)
    }
}
