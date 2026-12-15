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

object AutofillDomains {
    private fun prefs(context: Context) = context.getSharedPreferences("autofill-domain-settings", Context.MODE_PRIVATE)

    fun subdomainDomains(context: Context): Set<String> =
        prefs(context).getStringSet(SUBDOMAIN_DOMAINS, emptySet()).orEmpty().toSet()

    fun root(host: String): String? = registrableAutofillDomain(host)

    @Synchronized fun setEnabled(context: Context, domain: String, enabled: Boolean): Boolean {
        if (root(domain) != domain) return false
        val updated = subdomainDomains(context).toMutableSet()
        if (enabled) updated.add(domain) else updated.remove(domain)
        return prefs(context).edit().putStringSet(SUBDOMAIN_DOMAINS, updated).commit()
    }
}
