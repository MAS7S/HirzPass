package app.hirz.vault

import android.app.PendingIntent
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.CancellationSignal
import android.os.OutcomeReceiver
import androidx.annotation.RequiresApi
import androidx.credentials.exceptions.*
import androidx.credentials.provider.*
import java.time.Instant
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal fun JSONArray.objects() = (0 until length()).mapNotNull { optJSONObject(it) }
internal fun JSONObject.permits(list: String, id: String): Boolean {
    val entries = optJSONArray(list) ?: return true
    return entries.length() == 0 || entries.objects().any {
        it.optString("type") == "public-key" && it.optString("id").trimEnd('=') == id
    }
}

@RequiresApi(34)
class SiteCredentialService : CredentialProviderService() {
    private val requestIds = java.util.concurrent.atomic.AtomicInteger()
    private fun launch(profile: String, rp: String, record: String = "", password: Boolean = false): PendingIntent {
        val intent = Intent(this, SiteCredentialAuth::class.java).setAction(UUID.randomUUID().toString())
            .putExtra("profile", profile).putExtra("host", rp).putExtra("record", record).putExtra("password", password)
        return PendingIntent.getActivity(this, requestIds.incrementAndGet(), intent, PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    override fun onBeginGetCredentialRequest(request: BeginGetCredentialRequest, cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<BeginGetCredentialResponse, GetCredentialException>) {
        try {
            val vault = NativeVault(this)
            val profile = vault.profile
            val entries = mutableListOf<CredentialEntry>()
            if (profile != null) for (option in request.beginGetCredentialOptions.filterIsInstance<BeginGetPublicKeyCredentialOption>()) {
                val (options, rp) = runCatching {
                    val options = JSONObject(option.requestJson)
                    options to requestRpId(options, false) { request.callingAppInfo?.let { browserOrigin(it) } }
                }.getOrNull() ?: continue
                for (row in vault.index().objects()) {
                    if (cancellationSignal.isCanceled) return
                    val key = row.optJSONObject("siteKey") ?: continue
                    if (key.optString("rp") == rp && options.permits("allowCredentials", key.optString("id"))) {
                        // Android shows only the newest of several passkeys with the same name, so it needs the time.
                        // It accepts no empty name, and one refused entry would hide all the others.
                        entries.add(PublicKeyCredentialEntry(this, row.optString("title").ifBlank { rp },
                            launch(profile, rp, row.getString("id")), option,
                            lastUsedTime = key.optLong("createdAt").takeIf { it > 0 }?.let(Instant::ofEpochMilli),
                            icon = Icon.createWithResource(this, R.drawable.badge_passkey)))
                    }
                }
            }
            val caller = request.callingAppInfo
            if (profile != null && caller != null) for (option in request.beginGetCredentialOptions.filterIsInstance<BeginGetPasswordOption>()) {
                for (row in vault.index().objects()) {
                    if (cancellationSignal.isCanceled) return
                    val name = row.optString("login")
                    if (name.isBlank() || option.allowedUserIds.isNotEmpty() && name !in option.allowedUserIds) continue
                    // An unavailable password origin must not discard public-key entries
                    // already collected for the same combined Credential Manager request.
                    if (!runCatching { passwordMatches(caller, row) }.getOrDefault(false)) continue
                    entries.add(PasswordCredentialEntry(this, name, launch(profile, caller.packageName, row.getString("id"), true), option,
                        icon = Icon.createWithResource(this, row.badge())))
                }
            }
            callback.onResult(BeginGetCredentialResponse(entries))
        } catch (e: Exception) { callback.onError(GetCredentialUnknownException("Credential index unavailable")) }
    }

    override fun onBeginCreateCredentialRequest(request: BeginCreateCredentialRequest, cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<BeginCreateCredentialResponse, CreateCredentialException>) {
        try {
            val profile = NativeVault(this).profile
            val entries = if (profile != null && request is BeginCreatePublicKeyCredentialRequest) {
                val options = JSONObject(request.requestJson)
                if (NativePasskeys.algorithm(options) != null) {
                    val rp = requestRpId(options, true) { request.callingAppInfo?.let { browserOrigin(it) } }
                    listOf(CreateEntry(getString(R.string.app_name), launch(profile, rp)))
                } else emptyList()
            } else emptyList()
            callback.onResult(BeginCreateCredentialResponse(entries))
        } catch (e: Exception) { callback.onError(CreateCredentialUnknownException("Invalid creation request")) }
    }

    override fun onClearCredentialStateRequest(request: ProviderClearCredentialStateRequest, cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<Void?, ClearCredentialException>) = callback.onResult(null)
}
