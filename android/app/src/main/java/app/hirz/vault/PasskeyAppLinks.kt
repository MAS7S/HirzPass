package app.hirz.vault

import android.net.Uri
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONException
import org.json.JSONObject

internal enum class AppLinkStatus { LINKED, NOT_LINKED, UNAVAILABLE, REDIRECT }

internal val PASSKEY_APP_LINK_RELATIONS = listOf(
    "delegate_permission/common.get_login_creds",
    "delegate_permission/common.handle_all_urls",
)

internal fun requirePasskeyAppLink(
    directCheck: (() -> AppLinkStatus)? = null,
    diagnostics: DalDiagnostics = DalDiagnostics(),
    check: (relation: String) -> AppLinkStatus,
) {
    when (directCheck?.invoke()) {
        AppLinkStatus.LINKED -> return
        AppLinkStatus.NOT_LINKED -> throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_LINK_MISSING)
        AppLinkStatus.REDIRECT -> throw CredentialFailure(PasskeyFailure.ORIGIN_NOT_ALLOWED,
            PasskeyFailureDetail.APP_LINK_REDIRECT, diagnostics)
        else -> Unit
    }
    var unavailable = false
    // Android's Credential Provider sample also uses the verified App Links relation for passkeys.
    // Both checks use the exact RP, Android package and current signing certificate.
    for (relation in PASSKEY_APP_LINK_RELATIONS) {
        when (check(relation)) {
            AppLinkStatus.LINKED -> return
            AppLinkStatus.REDIRECT -> throw CredentialFailure(PasskeyFailure.ORIGIN_NOT_ALLOWED,
                PasskeyFailureDetail.APP_LINK_REDIRECT, diagnostics)
            AppLinkStatus.UNAVAILABLE -> unavailable = true
            AppLinkStatus.NOT_LINKED -> Unit
        }
    }
    if (unavailable) throw CredentialFailure(PasskeyFailure.UNKNOWN,
        PasskeyFailureDetail.APP_LINK_UNAVAILABLE, diagnostics)
    throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_LINK_MISSING)
}

internal fun passkeyAppLinkEndpoint(rp: String, packageName: String, fingerprint: String, relation: String): Uri =
    Uri.parse("https://digitalassetlinks.googleapis.com/v1/assetlinks:check").buildUpon()
        .appendQueryParameter("source.web.site", "https://$rp")
        .appendQueryParameter("relation", relation)
        .appendQueryParameter("target.android_app.package_name", packageName)
        .appendQueryParameter("target.android_app.certificate.sha256_fingerprint", fingerprint)
        .build()

internal fun appLinkStatus(body: JSONObject, diagnostics: DalDiagnostics = DalDiagnostics()): AppLinkStatus {
    val linked = body.opt("linked")
    val errors = body.optJSONArray("errorCode")
    if (errors != null && errors.length() > 0) {
        val problem = when {
            (0 until errors.length()).any { errors.optString(it) == "ERROR_CODE_REDIRECT" } -> DalProblem.REDIRECT
            errors.optString(0) == "ERROR_CODE_FETCH_ERROR" -> DalProblem.FETCH
            else -> DalProblem.ERROR
        }
        diagnostics.report(DalIssue(DalSource.API, problem))
        return if (problem == DalProblem.REDIRECT) AppLinkStatus.REDIRECT else AppLinkStatus.UNAVAILABLE
    }
    return when {
        body.has("error") || (body.has("errorCode") && errors == null) -> {
            diagnostics.report(DalIssue(DalSource.API, DalProblem.ERROR))
            AppLinkStatus.UNAVAILABLE
        }
        linked == true -> AppLinkStatus.LINKED
        linked == false || (!body.has("linked") && body.optString("maxAge").matches(Regex("[0-9]+(\\.[0-9]+)?s"))) ->
            AppLinkStatus.NOT_LINKED
        else -> {
            diagnostics.report(DalIssue(DalSource.API, DalProblem.RESPONSE))
            AppLinkStatus.UNAVAILABLE
        }
    }
}

internal fun verifyPasskeyAppLink(rp: String, packageName: String, fingerprint: String, http: DalHttp = DalHttp()) {
    requirePasskeyAppLink(
        directCheck = { http.statements(rp, packageName, fingerprint) },
        diagnostics = http.diagnostics,
    ) { relation ->
        val endpoint = passkeyAppLinkEndpoint(rp, packageName, fingerprint, relation)
        val json = http.read(endpoint.toString().toHttpUrl(), DalSource.API)
            ?: return@requirePasskeyAppLink AppLinkStatus.UNAVAILABLE
        try {
            appLinkStatus(JSONObject(json), http.diagnostics)
        } catch (_: JSONException) {
            http.diagnostics.report(DalIssue(DalSource.API, DalProblem.JSON))
            AppLinkStatus.UNAVAILABLE
        }
    }
}
