package app.hirz.vault

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.Bundle
import android.os.CancellationSignal
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.RelativeSizeSpan
import android.view.WindowManager
import android.content.Intent
import android.util.Base64
import androidx.annotation.RequiresApi
import androidx.biometric.BiometricPrompt as JetpackPrompt
import androidx.credentials.*
import androidx.credentials.provider.*
import com.google.common.net.InternetDomainName
import java.net.IDN
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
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

internal fun passkeyRpId(value: String): String {
    val host = runCatching { IDN.toASCII(value, IDN.USE_STD3_ASCII_RULES).lowercase() }.getOrNull()
    if (host == null || host.endsWith('.') || !InternetDomainName.isValid(host) ||
        !InternetDomainName.from(host).isUnderPublicSuffix) throw PasskeyFailure.RPID_INVALID.error()
    return host
}

// Only a verified web origin supplies a default RP. A package name is never an RP ID.
internal fun requestRpId(options: JSONObject, create: Boolean, origin: () -> String?): String {
    val container = if (create) options.getJSONObject("rp") else options
    val field = if (create) "id" else "rpId"
    if (!container.isNull(field)) return passkeyRpId(container.getString(field))
    val web = origin() ?: throw PasskeyFailure.RPID_INVALID.error()
    val uri = runCatching { URI(web) }.getOrNull()
    if (uri?.host == null || !uri.scheme.equals("https", ignoreCase = true)) {
        throw PasskeyFailure.RPID_INVALID.error()
    }
    return passkeyRpId(uri.host)
}

// Validate without rebuilding the origin string: its bytes are part of the signed ceremony.
internal fun passkeyOrigin(
    delegated: String?, rp: String, apkOrigin: () -> String,
    verifyAppLink: () -> Unit,
    related: (origin: String) -> Unit = { throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.WEB_ORIGIN_MISMATCH) },
): String {
    if (delegated != null && !delegated.startsWith("android:apk-key-hash:")) {
        val uri = runCatching { URI(delegated) }.getOrNull()
        val host = uri?.host?.lowercase()
        if (uri == null || !uri.scheme.equals("https", ignoreCase = true) || uri.userInfo != null ||
            uri.port > 65535 || host == null ||
            uri.query != null || uri.fragment != null ||
            (!uri.path.isNullOrEmpty() && uri.path != "/")) {
            throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.WEB_ORIGIN_MISMATCH)
        }
        // Another website may use this RP only when the RP itself says so.
        if (host != rp && !host.endsWith(".$rp")) related(delegated)
        return delegated
    }
    val expected = apkOrigin()
    if (delegated != null && delegated != expected) {
        throw PasskeyFailure.ORIGIN_NOT_ALLOWED.error(PasskeyFailureDetail.APP_SIGNER_MISMATCH)
    }
    verifyAppLink()
    return delegated ?: expected
}

/** Android's org.json gives the text "null" for a field that is null. */
internal fun JSONObject.text(field: String): String = if (isNull(field)) "" else optString(field)

/** The new account. A website may leave out both names, and then the account is called after the website. */
internal fun passkeyAccount(rp: String, user: JSONObject, key: JSONObject, now: Long): JSONObject =
    JSONObject().put("type", "password")
        .put("title", user.text("displayName").ifBlank { user.text("name").ifBlank { rp } })
        .put("username", user.text("name")).put("password", "").put("url", "https://$rp")
        .put("modifiedAt", now).put("siteKey", key)

internal fun passkeyClientData(create: Boolean, challenge: String, origin: String): ByteArray =
    JSONObject().put("type", if (create) "webauthn.create" else "webauthn.get")
        .put("challenge", challenge).put("origin", origin).put("crossOrigin", false)
        // Android's JSONStringer escapes '/' in HTTPS origins. WebAuthn's
        // limited verification algorithm compares the UTF-8 prefix bytewise.
        .toString().replace("\\/", "/").toByteArray(Charsets.UTF_8)

internal fun normalizedBase64Url(value: String): String {
    require(value.matches(Regex("[A-Za-z0-9_-]+={0,2}")))
    val canonical = b64(NativePasskeys.decode(value))
    require(canonical == value.trimEnd('=') && ('=' !in value || value.length % 4 == 0))
    return canonical
}

internal data class PasskeyClient(val json: String, val hash: ByteArray)

internal fun ceremonyClient(create: Boolean, challenge: String, origin: String, supplied: ByteArray?): PasskeyClient {
    val canonical = normalizedBase64Url(challenge)
    require(supplied == null || supplied.size == 32)
    // A privileged browser owns the exact original bytes (including crossOrigin/topOrigin).
    // Android expects a placeholder in the response. Never accept an opaque hash from an APK.
    if (supplied != null && !origin.startsWith("android:apk-key-hash:")) return PasskeyClient("", supplied)
    val bytes = passkeyClientData(create, canonical, origin)
    return PasskeyClient(b64(bytes), digest(bytes))
}

internal fun credentialResponse(create: Boolean, options: JSONObject, id: String, response: JSONObject, client: PasskeyClient): String {
    val results = JSONObject()
    if (create && options.optJSONObject("extensions")?.opt("credProps") == true) {
        results.put("credProps", JSONObject().put("rk", true))
    }
    return JSONObject().put("id", id).put("rawId", id).put("type", "public-key")
        .put("authenticatorAttachment", "platform").put("response", response.put("clientDataJSON", client.json))
        .put("clientExtensionResults", results).toString()
}

@RequiresApi(34)
internal fun Context.passkeyCallerSigningHash(caller: CallingAppInfo): ByteArray {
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

internal enum class SingleTap { CONFIRMED, CANCELLED, NONE }

/** Only a fingerprint or face counts. Without a clear answer the app asks by itself, once, also with the PIN. */
internal fun singleTap(result: BiometricPromptResult?): SingleTap = when {
    result?.authenticationResult?.authenticationType == JetpackPrompt.AUTHENTICATION_RESULT_TYPE_BIOMETRIC -> SingleTap.CONFIRMED
    result?.authenticationError?.errorCode in setOf(JetpackPrompt.ERROR_USER_CANCELED, JetpackPrompt.ERROR_CANCELED,
        JetpackPrompt.ERROR_NEGATIVE_BUTTON) -> SingleTap.CANCELLED
    else -> SingleTap.NONE
}

@RequiresApi(34)
class SiteCredentialAuth : Activity() {
    private val cancel = CancellationSignal()
    private val create by lazy { intent.getStringExtra("record").isNullOrEmpty() }
    private var started = false
    private var completed = false
    internal var unlock: FillUnlock? = null
    internal var explanation: AlertDialog? = null
    internal val gate = SaveGate()
    /** A thread that waits for the answer of [confirmOwner]. */
    @Volatile private var asked: CompletableFuture<PasskeyFailure?>? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        // Only the windows of Android are seen: no empty box and no dark layer of this one.
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT))
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.setWindowAnimations(0)
        // Back/outside dismissal must still complete the framework request.
        setResult(RESULT_OK, failureResult(PasskeyFailure.BIOMETRIC_CANCELLED))
    }

    override fun onPostResume() {
        super.onPostResume()
        if (started) return
        started = true
        val tap = singleTap(promptResult())
        if (tap == SingleTap.CANCELLED) return fail(PasskeyFailure.BIOMETRIC_CANCELLED)
        // When the vault cannot be read, the passkey waits outside, as before.
        val vault = if (create) runCatching { FillVault.find(this, intent.getStringExtra("profile")) }.getOrNull() else null
        when {
            vault != null -> openVault(vault, PasskeyTap.take(intent.getStringExtra("tap")).takeIf { tap == SingleTap.CONFIRMED })
            // The word of the window alone is not enough. The protected key must open too, and it does so only after a real check.
            tap == SingleTap.CONFIRMED -> confirmAgain()
            else -> askFirst()
        }
    }

    /** Opens the vault only for the new passkey: autofill stays locked. */
    private fun openVault(vault: SealedVault, key: PasskeyTap.Key?) {
        val opening = FillUnlock(this, vault, object : UnlockUse {
            override fun confirmed() {
                passkeyTrace("AUTH", "VERIFIED")
                FillMemory.authorize(this@SiteCredentialAuth)
            }
            override fun opened(core: VaultCore, begun: Long): Boolean {
                FillMemory.watchScreen(this@SiteCredentialAuth)
                if (!FillMemory.interactive(this@SiteCredentialAuth)) { core.close(); return false }
                openPicker(OpenedVault(vault, core))
                return true
            }
            override fun locked() =
                if (FillMemory.interactive(this@SiteCredentialAuth)) confirmAgain() else fail(PasskeyFailure.UNLOCK_FAILED)
            override fun cancelled() = fail(PasskeyFailure.BIOMETRIC_CANCELLED)
        })
        unlock = opening
        if (key != null && key.name == vault.deviceKey) opening.start(key) else opening.start()
    }

    /** What the window of Android 15 found out when the entry was chosen there. */
    private fun promptResult(): BiometricPromptResult? = runCatching {
        if (create) PendingIntentHandler.retrieveProviderCreateCredentialRequest(intent)?.biometricPromptResult
        else PendingIntentHandler.retrieveProviderGetCredentialRequest(intent)?.biometricPromptResult
    }.getOrNull()

    private fun confirmed() {
        passkeyTrace("AUTH", "VERIFIED")
        FillMemory.authorize(this)
        openPicker()
    }

    private fun confirmAgain() = if (NativeVault(this).ownerConfirmed()) confirmed() else askFirst()

    private fun askFirst() = ask { if (it == null) confirmed() else fail(it) }

    /** Checks the owner for a passkey that the vault could not take. Only for the thread that saves it. */
    internal fun confirmOwner(): PasskeyFailure? {
        val answer = CompletableFuture<PasskeyFailure?>()
        asked = answer
        runOnUiThread {
            if (isFinishing || isDestroyed) answer.complete(PasskeyFailure.BIOMETRIC_CANCELLED)
            else if (NativeVault(this).ownerConfirmed()) { FillMemory.authorize(this); answer.complete(null) }
            else ask { if (it == null) FillMemory.authorize(this); answer.complete(it) }
        }
        return answer.get()
    }

    /** Asks for the fingerprint or the screen lock. [done] gets null when the owner was there. */
    private fun ask(done: (PasskeyFailure?) -> Unit) {
        passkeyTrace("AUTH", "START")
        try {
            BiometricPrompt.Builder(this)
                .setTitle(getString(R.string.app_name))
                .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
                .build().authenticate(cancel, mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        if (completed || isFinishing || isDestroyed) return
                        done(null)
                    }
                    override fun onAuthenticationError(code: Int, message: CharSequence) {
                        done(if (code in setOf(BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED,
                            BiometricPrompt.BIOMETRIC_ERROR_CANCELED))
                            PasskeyFailure.BIOMETRIC_CANCELLED else PasskeyFailure.UNLOCK_FAILED)
                    }
                })
        } catch (_: Exception) { done(PasskeyFailure.UNLOCK_FAILED) }
    }

    /** Back and a touch beside the window end here too. While the passkey is being saved it is too late to cancel. */
    override fun finish() {
        if (gate.leave()) super.finish()
    }

    /** Android can also end this window without [finish]. Then nobody hears the answer, so nothing may be saved any more. */
    override fun onDestroy() {
        gate.leave()
        cancel.cancel()
        unlock?.stop()
        explanation?.dismiss()
        asked?.complete(PasskeyFailure.BIOMETRIC_CANCELLED)
        super.onDestroy()
    }

    private fun failureResult(reason: PasskeyFailure) = Intent().also {
        if (create) PendingIntentHandler.setCreateCredentialException(it, reason.createException())
        else PendingIntentHandler.setGetCredentialException(it, reason.getException())
    }

    internal fun fail(reason: PasskeyFailure, detail: PasskeyFailureDetail? = null, diagnostics: DalDiagnostics? = null) {
        val diagnosis = diagnostics?.summary().orEmpty()
        val code = when {
            diagnosis.isNotEmpty() -> "${detail?.name ?: reason.name} ($diagnosis)"
            detail != null -> "${reason.name} (${detail.name})"
            else -> reason.name
        }
        passkeyTrace("FAIL", code)
        // Whoever cancelled knows why there is no passkey.
        if (create && reason != PasskeyFailure.BIOMETRIC_CANCELLED) explain(reason, detail, code, diagnostics?.offline == true)
        else complete(failureResult(reason))
    }

    /** A toast ends after two lines, which is too short for the reason and the code. */
    private fun explain(reason: PasskeyFailure, detail: PasskeyFailureDetail?, code: String, offline: Boolean) {
        if (completed || isFinishing || isDestroyed) return
        completed = true
        gate.end()
        setResult(RESULT_OK, failureResult(reason)) // The website gets this answer when the window closes, in any way.
        val text = SpannableStringBuilder(getString(reason.message(detail), intent.getStringExtra("host").orEmpty()))
        if (offline) text.append(" ").append(getString(R.string.passkey_check_connection))
        text.append("\n\n")
        val start = text.length
        text.append(code).setSpan(RelativeSizeSpan(0.75f), start, text.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        explanation = AlertDialog.Builder(this, R.style.HirzAutofillAlert).setTitle(R.string.passkey_not_created).setMessage(text)
            .setPositiveButton(android.R.string.ok, null)
            .setOnDismissListener { finish() }
            .show()
    }

    private fun complete(result: Intent) {
        if (completed || isFinishing || isDestroyed) return
        completed = true
        gate.end()
        setResult(RESULT_OK, result)
        finish()
    }

    private fun verifyAppLink(caller: CallingAppInfo, rp: String, hash: ByteArray) {
        val fingerprint = hash.joinToString(":") { "%02X".format(it) }
        verifyPasskeyAppLink(rp, caller.packageName, fingerprint)
    }

    /** Closes [opened] in the end. */
    private fun openPicker(opened: OpenedVault? = null) {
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
                    require(requestRpId(options, true) { browserOrigin(caller) } == rp)
                    val user = options.getJSONObject("user")
                    val handle = normalizedBase64Url(user.getString("id"))
                    require(NativePasskeys.decode(handle).size in 1..64)
                    user.put("id", handle)
                } else {
                    val request = requireNotNull(PendingIntentHandler.retrieveProviderGetCredentialRequest(intent))
                    caller = request.callingAppInfo
                    val pk = request.credentialOptions.filterIsInstance<GetPublicKeyCredentialOption>().single {
                        runCatching { requestRpId(JSONObject(it.requestJson), false) { browserOrigin(caller) } }.getOrNull() == rp
                    }
                    options = JSONObject(pk.requestJson)
                    suppliedHash = pk.clientDataHash
                }
                stage = "ORIGIN"
                require(passkeyRpId(rp) == rp)
                val delegatedOrigin = browserOrigin(caller)
                val signerHash by lazy { passkeyCallerSigningHash(caller) }
                val origin = passkeyOrigin(delegatedOrigin, rp,
                    { "android:apk-key-hash:" + b64(signerHash) },
                    { verifyAppLink(caller, rp, signerHash) },
                    { verifyRelatedOrigin(rp, it) })
                val client = ceremonyClient(create, options.getString("challenge"), origin, suppliedHash)
                stage = "VAULT"
                val vault = NativeVault(this)
                val profile = requireNotNull(intent.getStringExtra("profile"))
                require(vault.profile == profile)
                val id: String
                val response: JSONObject
                var account: JSONObject? = null
                if (create) {
                    val algorithm = NativePasskeys.algorithm(options) ?: throw PasskeyFailure.ALG_UNSUPPORTED.error()
                    for (row in vault.index().objects()) {
                        val key = row.optJSONObject("siteKey") ?: continue
                        if (key.optString("rp") == rp && (options.optJSONArray("excludeCredentials")?.length() ?: 0) > 0 && options.permits("excludeCredentials", key.optString("id"))) throw PasskeyFailure.CREDENTIAL_EXISTS.error()
                    }
                    passkeyTrace("CREATE", "GENERATE")
                    stage = "GENERATE"
                    val (key, registration) = NativePasskeys.create(rp, options.getJSONObject("user"), algorithm)
                    key.put("createdAt", System.currentTimeMillis())
                    id = key.getString("id")
                    response = registration
                    account = passkeyAccount(rp, options.getJSONObject("user"), key, System.currentTimeMillis())
                } else {
                    val key = vault.passkey(requireNotNull(intent.getStringExtra("record")), profile)
                    id = key.getString("id")
                    require(options.permits("allowCredentials", id))
                    response = NativePasskeys.sign(key, rp, client.hash)
                }
                stage = "RESPONSE"
                val json = credentialResponse(create, options, id, response, client)
                require(vault.profile == profile)
                val result = Intent()
                if (create) PendingIntentHandler.setCreateCredentialResponse(result, CreatePublicKeyCredentialResponse(json))
                else PendingIntentHandler.setGetCredentialResponse(result, GetCredentialResponse(PublicKeyCredential(json)))
                if (account != null) {
                    // The last step that can fail. It is stored and read back before the website or app hears anything.
                    stage = "SAVE"
                    PasskeySave(this, vault, gate, ::confirmOwner).save(profile, account, opened)
                }
                runOnUiThread { passkeyTrace("RESULT", "SUCCESS"); complete(result); if (create) HirzDevicePlugin.passkeySaved() }
            } catch (e: Exception) {
                passkeyTrace("ERROR_AT", stage)
                val reason = when (e) {
                    is CredentialFailure -> e.reason
                    is org.json.JSONException, is IllegalArgumentException, is ClassCastException -> PasskeyFailure.INVALID_REQUEST
                    is android.security.keystore.UserNotAuthenticatedException -> PasskeyFailure.UNLOCK_FAILED
                    else -> PasskeyFailure.UNKNOWN
                }
                val failure = e as? CredentialFailure
                runOnUiThread { fail(reason, failure?.detail, failure?.diagnostics) }
            } finally {
                opened?.core?.close()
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
