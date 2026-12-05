package app.hirz.vault

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Bundle
import android.os.CancellationSignal
import android.view.WindowManager
import android.widget.Toast
import android.content.Intent
import android.util.Base64
import androidx.annotation.RequiresApi
import androidx.credentials.*
import androidx.credentials.provider.*
import com.google.common.net.InternetDomainName
import java.net.URI
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject

private fun b64(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
private fun digest(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)

@RequiresApi(34)
internal fun Context.browserOrigin(caller: CallingAppInfo): String? {
    // Snapshot of https://www.gstatic.com/gpm-passkeys-privileged-apps/apps.json
    val allowlist = resources.openRawResource(R.raw.privileged_apps).bufferedReader().use { it.readText() }
    return checkedBrowserOrigin { caller.getOrigin(allowlist) }
}

internal fun checkedBrowserOrigin(resolve: () -> String?): String? =
    try { resolve() } catch (_: IllegalStateException) {
        throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.CALLER_NOT_PRIVILEGED)
    }

// Validate without rebuilding the origin string: its bytes are part of the signed ceremony.
internal fun passkeyOrigin(
    delegated: String?, rp: String, apkOrigin: () -> String,
    verifyAppLink: () -> Unit,
): String {
    if (delegated != null && !delegated.startsWith("android:apk-key-hash:")) {
        val uri = runCatching { URI(delegated) }.getOrNull()
        if (uri == null || uri.scheme != "https" || uri.userInfo != null ||
            uri.query != null || uri.fragment != null ||
            (!uri.path.isNullOrEmpty() && uri.path != "/") ||
            (uri.host != rp && uri.host?.endsWith(".$rp") != true)) {
            throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.WEB_ORIGIN_MISMATCH)
        }
        return delegated
    }
    val expected = apkOrigin()
    if (delegated != null && delegated != expected) {
        throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_SIGNER_MISMATCH)
    }
    verifyAppLink()
    return delegated ?: expected
}

internal fun passkeyClientData(create: Boolean, challenge: String, origin: String): ByteArray =
    JSONObject().put("type", if (create) "webauthn.create" else "webauthn.get")
        .put("challenge", challenge).put("origin", origin).put("crossOrigin", false)
        .toString().toByteArray(Charsets.UTF_8)

@RequiresApi(34)
private fun Context.passkeyCallerSigningHash(caller: CallingAppInfo): ByteArray {
    val frameworkSigner = caller.signingInfo.apkContentsSigners?.singleOrNull()
        ?: throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_SIGNER_MISMATCH)
    val frameworkHash = digest(frameworkSigner.toByteArray())
    val pkg = try {
        packageManager.getPackageInfo(
            caller.packageName, PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
        )
    } catch (_: PackageManager.NameNotFoundException) {
        // Android package visibility can hide the app from this lookup. Credential Manager
        // already supplied SigningInfo for the calling package in the framework request.
        return frameworkHash
    }
    val installedSigner = pkg.signingInfo?.apkContentsSigners?.singleOrNull()
        ?: throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_SIGNER_MISMATCH)
    val installedHash = digest(installedSigner.toByteArray())
    if (!MessageDigest.isEqual(frameworkHash, installedHash)) {
        throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_SIGNER_MISMATCH)
    }
    return installedHash
}

@RequiresApi(34)
internal fun Context.passwordMatches(caller: CallingAppInfo, row: JSONObject): Boolean {
    val web = browserOrigin(caller)
    if (web != null) {
        val uri = URI(web)
        val hosts = row.optJSONArray("hosts") ?: return false
        return uri.scheme == "https" && uri.port in listOf(-1, 443) &&
            (0 until hosts.length()).any { hosts.optString(it) == uri.host }
    }
    val signature = caller.signingInfo.apkContentsSigners?.singleOrNull() ?: return false
    val hash = digest(signature.toByteArray()).joinToString("") { "%02X".format(it) }
    return row.optJSONArray("apps")?.objects()?.any {
        it.optString("pkg") == caller.packageName && it.optString("signature") == hash
    } == true
}

@RequiresApi(34)
class SiteCredentialAuth : Activity() {
    private val cancel = CancellationSignal()
    private val create by lazy { intent.getStringExtra("record").isNullOrEmpty() }
    private var started = false
    private var completed = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        // Back/outside dismissal must still complete the framework request.
        setResult(RESULT_OK, failureResult(PasskeyFailure.BIOMETRIC_CANCELLED))
    }

    override fun onPostResume() {
        super.onPostResume()
        if (started) return
        started = true
        passkeyTrace("AUTH", "START")
        try {
            BiometricPrompt.Builder(this)
                .setTitle(getString(R.string.app_name))
                .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
                .build().authenticate(cancel, mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        if (completed || isFinishing || isDestroyed) return
                        passkeyTrace("AUTH", "VERIFIED")
                        FillMemory.authorize(this@SiteCredentialAuth)
                        openPicker()
                    }
                    override fun onAuthenticationError(code: Int, message: CharSequence) {
                        fail(if (code in setOf(BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED,
                            BiometricPrompt.BIOMETRIC_ERROR_CANCELED))
                            PasskeyFailure.BIOMETRIC_CANCELLED else PasskeyFailure.UNLOCK_FAILED)
                    }
                })
        } catch (_: Exception) { fail(PasskeyFailure.UNLOCK_FAILED) }
    }

    override fun onDestroy() {
        cancel.cancel()
        super.onDestroy()
    }

    private fun failureResult(reason: PasskeyFailure) = Intent().also {
        if (create) PendingIntentHandler.setCreateCredentialException(it, reason.createException())
        else PendingIntentHandler.setGetCredentialException(it, reason.getException())
    }

    internal fun fail(reason: PasskeyFailure, detail: PasskeyFailureDetail? = null) {
        val code = if (detail == null) reason.name else "${reason.name} (${detail.name})"
        passkeyTrace("FAIL", code)
        if (create && !isFinishing && !isDestroyed) {
            Toast.makeText(this, "Passkey creation failed: $code", Toast.LENGTH_SHORT).show()
        }
        complete(failureResult(reason))
    }

    private fun complete(result: Intent) {
        if (completed || isFinishing || isDestroyed) return
        completed = true
        setResult(RESULT_OK, result)
        finish()
    }

    private fun verifyAppLink(caller: CallingAppInfo, rp: String, hash: ByteArray) {
        val fingerprint = hash.joinToString(":") { "%02X".format(it) }
        requirePasskeyAppLink(
            directCheck = { checkPasskeyStatementList(rp, caller.packageName, fingerprint) },
        ) { relation ->
            checkPasskeyAppLink(passkeyAppLinkEndpoint(rp, caller.packageName, fingerprint, relation))
        }
    }

    private fun openPicker() {
        Thread {
            var stage = "REQUEST"
            try {
                if (intent.getBooleanExtra("password", false)) {
                    val request = requireNotNull(PendingIntentHandler.retrieveProviderGetCredentialRequest(intent))
                    val vault = NativeVault(this)
                    val account = vault.selectedCredential(requireNotNull(intent.getStringExtra("profile")),
                        requireNotNull(intent.getStringExtra("record"))) { passwordMatches(request.callingAppInfo, it) }
                    val name = account.getString("username")
                    require(request.credentialOptions.filterIsInstance<GetPasswordOption>().any {
                        it.allowedUserIds.isEmpty() || name in it.allowedUserIds
                    })
                    val result = Intent()
                    PendingIntentHandler.setGetCredentialResponse(result, GetCredentialResponse(PasswordCredential(name, account.getString("password"))))
                    runOnUiThread { complete(result) }
                    return@Thread
                }
                val rp = requireNotNull(intent.getStringExtra("host"))
                val caller: CallingAppInfo
                val options: JSONObject
                val suppliedHash: ByteArray?
                if (create) {
                    val request = requireNotNull(PendingIntentHandler.retrieveProviderCreateCredentialRequest(intent))
                    val pk = request.callingRequest as CreatePublicKeyCredentialRequest
                    caller = request.callingAppInfo
                    options = JSONObject(pk.requestJson)
                    suppliedHash = pk.clientDataHash
                    require(options.getJSONObject("rp").getString("id") == rp)
                    if (options.getJSONArray("pubKeyCredParams").objects().none { it.optString("type") == "public-key" && it.optInt("alg") == -7 }) throw PasskeyFailure.ALG_UNSUPPORTED.error()
                    val handle = options.getJSONObject("user").getString("id")
                    require(Base64.decode(handle, Base64.URL_SAFE).size in 1..64)
                } else {
                    val request = requireNotNull(PendingIntentHandler.retrieveProviderGetCredentialRequest(intent))
                    val pk = request.credentialOptions.filterIsInstance<GetPublicKeyCredentialOption>().single { JSONObject(it.requestJson).getString("rpId") == rp }
                    caller = request.callingAppInfo
                    options = JSONObject(pk.requestJson)
                    suppliedHash = pk.clientDataHash
                }
                stage = "ORIGIN"
                if (!InternetDomainName.isValid(rp) || !InternetDomainName.from(rp).isUnderPublicSuffix ||
                    InternetDomainName.from(rp).toString() != rp) throw PasskeyFailure.RPID_INVALID.error()
                val delegatedOrigin = browserOrigin(caller)
                val signerHash by lazy { passkeyCallerSigningHash(caller) }
                val origin = passkeyOrigin(delegatedOrigin, rp,
                    { "android:apk-key-hash:" + b64(signerHash) },
                    { verifyAppLink(caller, rp, signerHash) })
                require(suppliedHash == null || delegatedOrigin != null && suppliedHash.size == 32)
                val challenge = options.getString("challenge")
                require(challenge.isNotEmpty() && b64(Base64.decode(challenge, Base64.URL_SAFE)) == challenge)
                val client = passkeyClientData(create, challenge, origin)
                val clientHash = digest(client)
                stage = "VAULT"
                val vault = NativeVault(this)
                val profile = requireNotNull(intent.getStringExtra("profile"))
                require(vault.profile == profile)
                val id: String
                val response: JSONObject
                if (create) {
                    for (row in vault.index().objects()) {
                        val key = row.optJSONObject("siteKey") ?: continue
                        if (key.optString("rp") == rp && (options.optJSONArray("excludeCredentials")?.length() ?: 0) > 0 && options.permits("excludeCredentials", key.optString("id"))) throw PasskeyFailure.CREDENTIAL_EXISTS.error()
                    }
                    passkeyTrace("CREATE", "GENERATE")
                    stage = "GENERATE"
                    val (key, registration) = NativePasskeys.create(rp, options.getJSONObject("user"))
                    key.put("createdAt", System.currentTimeMillis())
                    id = key.getString("id")
                    response = registration
                    val user = options.getJSONObject("user")
                    val account = JSONObject().put("type", "password").put("title", user.optString("displayName", user.getString("name")))
                        .put("username", user.getString("name")).put("password", "").put("url", "https://$rp")
                        .put("modifiedAt", System.currentTimeMillis()).put("siteKey", key)
                    stage = "SAVE"
                    try { vault.savePasskey(profile, account) } catch (_: Exception) { throw PasskeyFailure.SAVE_FAILED.error() }
                } else {
                    val key = vault.passkey(requireNotNull(intent.getStringExtra("record")), profile)
                    id = key.getString("id")
                    require(options.permits("allowCredentials", id))
                    response = NativePasskeys.sign(key, rp, suppliedHash ?: clientHash)
                }
                stage = "RESPONSE"
                // A privileged caller that supplied a different hash has its own original JSON.
                // Returning locally generated bytes in that case would break signature verification.
                response.put("clientDataJSON",
                    if (suppliedHash == null || MessageDigest.isEqual(suppliedHash, clientHash)) b64(client) else "")
                val json = JSONObject().put("id",id).put("rawId",id).put("type","public-key")
                    .put("response",response).put("clientExtensionResults",JSONObject()).toString()
                require(vault.profile == profile)
                val result = Intent()
                if (create) PendingIntentHandler.setCreateCredentialResponse(result, CreatePublicKeyCredentialResponse(json))
                else PendingIntentHandler.setGetCredentialResponse(result, GetCredentialResponse(PublicKeyCredential(json)))
                runOnUiThread { passkeyTrace("RESULT", "SUCCESS"); complete(result) }
            } catch (e: Exception) {
                passkeyTrace("ERROR_AT", stage)
                val reason = when (e) {
                    is CredentialFailure -> e.reason
                    is org.json.JSONException, is IllegalArgumentException, is ClassCastException -> PasskeyFailure.INVALID_REQUEST
                    is android.security.keystore.UserNotAuthenticatedException -> PasskeyFailure.UNLOCK_FAILED
                    else -> PasskeyFailure.UNKNOWN
                }
                runOnUiThread { fail(reason, (e as? CredentialFailure)?.detail) }
            }
        }.start()
    }
}

@RequiresApi(34)
class SiteCredentialVault : MainActivity() {
    private var consumed = false
    fun takeRequest(): String? {
        if (consumed || isFinishing) return null
        if (android.os.SystemClock.elapsedRealtime() - intent.getLongExtra("verified", -120001L) !in 0L..120000L) {
            runOnUiThread { finish() }
            return null
        }
        consumed = true
        return intent.getStringExtra("request")
    }
    fun complete(value: String?) = runOnUiThread {
        if (consumed && !isFinishing && value != null) {
            val result = Intent()
            if (JSONObject(intent.getStringExtra("request")!!).getBoolean("create")) {
                PendingIntentHandler.setCreateCredentialResponse(result, CreatePublicKeyCredentialResponse(value))
            } else {
                PendingIntentHandler.setGetCredentialResponse(result, GetCredentialResponse(PublicKeyCredential(value)))
            }
            setResult(RESULT_OK, result)
        }
        finish()
    }
}
