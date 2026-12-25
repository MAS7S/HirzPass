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

/** Each account has its own choices. The first account on the device keeps the name used before there were several. */
object AutofillDomains {
    private fun prefs(context: Context) = context.getSharedPreferences("autofill-domain-settings", Context.MODE_PRIVATE)

    private fun key(account: String) = if (account.isEmpty()) SUBDOMAIN_DOMAINS else "$SUBDOMAIN_DOMAINS.$account"

    /** Autofill uses the choices of the account whose vault it can fill from. */
    @JvmOverloads
    fun subdomainDomains(context: Context, account: String = NativeVault.activeAccount(context)): Set<String> =
        prefs(context).getStringSet(key(account), emptySet()).orEmpty().toSet()

    fun root(host: String): String? = registrableAutofillDomain(host)

    @JvmOverloads
    @Synchronized fun setEnabled(
        context: Context,
        domain: String,
        enabled: Boolean,
        account: String = NativeVault.activeAccount(context),
    ): Boolean {
        if (root(domain) != domain) return false
        val updated = subdomainDomains(context, account).toMutableSet()
        if (enabled) updated.add(domain) else updated.remove(domain)
        return prefs(context).edit().putStringSet(key(account), updated).commit()
    }

    @Synchronized fun forget(context: Context, account: String): Boolean =
        prefs(context).edit().remove(key(account)).commit()
}
