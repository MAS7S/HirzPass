package app.hirz.vault

import android.content.Context
import com.google.common.net.InternetDomainName
import java.net.IDN
import java.util.Locale

private const val SUBDOMAIN_DOMAINS = "subdomain_domains"

private fun normalizedHost(host: String): String? = runCatching {
    IDN.toASCII(host.trim().trimEnd('.'), IDN.USE_STD3_ASCII_RULES).lowercase(Locale.ROOT)
        .takeIf { it.isNotEmpty() }
}.getOrNull()

internal fun registrableAutofillDomain(host: String): String? = normalizedHost(host)?.let {
    runCatching { InternetDomainName.from(it).topPrivateDomain().toString() }.getOrNull()
}

private fun strictAutofillHostKey(host: String): String {
    val stripped = host.removePrefix("www.")
    val hostDomain = registrableAutofillDomain(host)
    if (stripped != host && hostDomain != null && registrableAutofillDomain(stripped) == hostDomain) {
        return stripped
    }
    return host
}

internal fun matchesAutofillHost(
    saved: String,
    target: String,
    subdomainDomains: Set<String> = emptySet(),
): Boolean {
    val savedHost = normalizedHost(saved) ?: return false
    val targetHost = normalizedHost(target) ?: return false
    if (savedHost == targetHost || strictAutofillHostKey(savedHost) == strictAutofillHostKey(targetHost)) {
        return true
    }
    val domain = registrableAutofillDomain(targetHost) ?: return false
    return domain in subdomainDomains && domain == registrableAutofillDomain(savedHost)
}

/**
 * Each vault has its own choices. Before, they belonged to the account, whose set a vault from that time takes over
 * once. The first account on the device keeps the name used before there were several.
 */
object AutofillDomains {
    private fun prefs(context: Context) = context.getSharedPreferences("autofill-domain-settings", Context.MODE_PRIVATE)

    private fun accountKey(account: String) =
        if (account.isEmpty()) SUBDOMAIN_DOMAINS else "$SUBDOMAIN_DOMAINS.$account"

    private fun vaultKey(profile: String) = "$SUBDOMAIN_DOMAINS.vault.$profile"

    private fun read(context: Context, key: String): Set<String> =
        prefs(context).getStringSet(key, emptySet()).orEmpty().toSet()

    /** Autofill uses the choices of the vault it can fill from. One that was not opened since the update has those of its account. */
    @JvmOverloads
    fun subdomainDomains(
        context: Context,
        profile: String = NativeVault.activeProfile(context).orEmpty(),
        account: String = NativeVault.activeAccount(context),
    ): Set<String> =
        read(context, if (prefs(context).contains(vaultKey(profile))) vaultKey(profile) else accountKey(account))

    /** Gives a vault its own choices once: those of its account when it is from before, otherwise none. */
    @Synchronized fun start(context: Context, profile: String, account: String, earlier: Boolean) {
        if (profile.isEmpty() || prefs(context).contains(vaultKey(profile))) return
        val choices = if (earlier) read(context, accountKey(account)) else emptySet()
        check(prefs(context).edit().putStringSet(vaultKey(profile), choices).commit())
    }

    fun root(host: String): String? = registrableAutofillDomain(host)

    @Synchronized fun setEnabled(context: Context, domain: String, enabled: Boolean, profile: String): Boolean {
        if (profile.isEmpty() || root(domain) != domain) return false
        val updated = subdomainDomains(context, profile).toMutableSet()
        if (enabled) updated.add(domain) else updated.remove(domain)
        return prefs(context).edit().putStringSet(vaultKey(profile), updated).commit()
    }

    private fun appsKey(profile: String) = "confirmed_apps.vault.$profile"

    /**
     * Whether the owner confirmed this app before its first login. It counts for the [signature] of that app only, so another
     * app with the same package name is asked about again. An app without one clear signature is never confirmed.
     */
    fun isConfirmedApp(context: Context, profile: String, pkg: String, signature: String?): Boolean =
        !signature.isNullOrEmpty() && "$pkg=$signature" in read(context, appsKey(profile))

    @Synchronized fun confirmApp(context: Context, profile: String, pkg: String, signature: String?) {
        if (profile.isEmpty() || pkg.isEmpty() || signature.isNullOrEmpty()) return
        prefs(context).edit().putStringSet(appsKey(profile), read(context, appsKey(profile)) + "$pkg=$signature").commit()
    }

    @Synchronized fun forgetVault(context: Context, profile: String): Boolean =
        prefs(context).edit().remove(vaultKey(profile)).remove(appsKey(profile)).commit()

    @Synchronized fun forget(context: Context, account: String): Boolean =
        prefs(context).edit().remove(accountKey(account)).commit()
}
