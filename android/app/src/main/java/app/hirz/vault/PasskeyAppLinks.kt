package app.hirz.vault

import android.net.Uri
import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import org.json.JSONException
import org.json.JSONObject

internal enum class AppLinkStatus { LINKED, NOT_LINKED, UNAVAILABLE }

internal val PASSKEY_APP_LINK_RELATIONS = listOf(
    "delegate_permission/common.get_login_creds",
    "delegate_permission/common.handle_all_urls",
)

internal fun requirePasskeyAppLink(
    directCheck: (() -> AppLinkStatus)? = null,
    check: (relation: String) -> AppLinkStatus,
) {
    when (directCheck?.invoke()) {
        AppLinkStatus.LINKED -> return
        AppLinkStatus.NOT_LINKED -> throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_LINK_MISSING)
        else -> Unit
    }
    var unavailable = false
    // Android's Credential Provider sample also uses the verified App Links relation for passkeys.
    // Both checks use the exact RP, Android package and current signing certificate.
    for (relation in PASSKEY_APP_LINK_RELATIONS) {
        when (check(relation)) {
            AppLinkStatus.LINKED -> return
            AppLinkStatus.UNAVAILABLE -> unavailable = true
            AppLinkStatus.NOT_LINKED -> Unit
        }
    }
    if (unavailable) throw PasskeyFailure.UNKNOWN.error(PasskeyFailureDetail.APP_LINK_UNAVAILABLE)
    throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_LINK_MISSING)
}

internal fun passkeyAppLinkEndpoint(rp: String, packageName: String, fingerprint: String, relation: String): Uri =
    Uri.parse("https://digitalassetlinks.googleapis.com/v1/assetlinks:check").buildUpon()
        .appendQueryParameter("source.web.site", "https://$rp")
        .appendQueryParameter("relation", relation)
        .appendQueryParameter("target.android_app.package_name", packageName)
        .appendQueryParameter("target.android_app.certificate.sha256_fingerprint", fingerprint)
        .build()

internal fun appLinkStatus(body: JSONObject): AppLinkStatus {
    val linked = body.opt("linked")
    return when {
        linked == true -> AppLinkStatus.LINKED
        (body.optJSONArray("errorCode")?.length() ?: 0) > 0 -> AppLinkStatus.UNAVAILABLE
        linked == false || (!body.has("linked") && body.optString("maxAge").isNotEmpty()) ->
            AppLinkStatus.NOT_LINKED
        else -> AppLinkStatus.UNAVAILABLE
    }
}

internal fun checkPasskeyAppLink(endpoint: Uri): AppLinkStatus {
    val connection = URL(endpoint.toString()).openConnection() as HttpsURLConnection
    try {
        connection.connectTimeout = 5000
        connection.readTimeout = 5000
        connection.instanceFollowRedirects = false
        if (connection.responseCode != 200) return AppLinkStatus.UNAVAILABLE
        val body = connection.inputStream.bufferedReader().use { JSONObject(it.readText()) }
        return appLinkStatus(body)
    } catch (_: IOException) {
        return AppLinkStatus.UNAVAILABLE
    } catch (_: JSONException) {
        return AppLinkStatus.UNAVAILABLE
    } finally {
        connection.disconnect()
    }
}
