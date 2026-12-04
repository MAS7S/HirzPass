package app.hirz.vault

import android.content.Context
import com.google.common.net.InternetDomainName
import java.net.IDN
import java.util.Locale

private const val STRICT_DOMAINS = "strict_domains"

private fun normalizedHost(host: String): String? = runCatching {
    IDN.toASCII(host.trim().trimEnd('.'), IDN.USE_STD3_ASCII_RULES).lowercase(Locale.ROOT)
        .takeIf { it.isNotEmpty() }
}.getOrNull()

internal fun registrableAutofillDomain(host: String): String? = normalizedHost(host)?.let {
    runCatching { InternetDomainName.from(it).topPrivateDomain().toString() }.getOrNull()
}

internal fun matchesAutofillHost(saved: String, target: String, strictDomains: Set<String>): Boolean {
    val savedHost = normalizedHost(saved) ?: return false
    val targetHost = normalizedHost(target) ?: return false
    if (savedHost == targetHost) return true
    val domain = registrableAutofillDomain(targetHost) ?: return false
    return domain !in strictDomains && domain == registrableAutofillDomain(savedHost)
}

object AutofillDomains {
    private fun prefs(context: Context) = context.getSharedPreferences("autofill-domain-settings", Context.MODE_PRIVATE)

    fun strict(context: Context): Set<String> = prefs(context).getStringSet(STRICT_DOMAINS, emptySet()).orEmpty().toSet()

    fun root(host: String): String? = registrableAutofillDomain(host)

    @Synchronized fun setEnabled(context: Context, domain: String, enabled: Boolean): Boolean {
        if (root(domain) != domain) return false
        val updated = strict(context).toMutableSet()
        if (enabled) updated.remove(domain) else updated.add(domain)
        return prefs(context).edit().putStringSet(STRICT_DOMAINS, updated).commit()
    }
}
