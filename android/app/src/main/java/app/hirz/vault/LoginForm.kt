package app.hirz.vault

import android.view.autofill.AutofillId
import org.json.JSONArray

/**
 * A field that a login can go into. [origin] is the website that asks for it: null when the page names none, and empty when
 * it must get no account by itself. Then [frame] tells apart what is not the same website. [onlyAsked] is a field for something
 * else, such as a search or the name of a person: it is here only because the owner asks in it, and is never part of a login. [neverSaved] is filled as a
 * username only because its labels sound like one: if they mislead, it holds a password, which must not become a username.
 * [namedLogin] is one with which the website itself speaks of a login.
 */
internal data class AutofillField(val id: AutofillId, val kind: FieldKind, val focused: Boolean, val origin: String?, val window: Int,
    val webInput: Boolean, val frame: Int, val newPassword: Boolean, val onlyAsked: Boolean = false,
    val neverSaved: Boolean = false, val addressPart: AddressPart? = null, val namedLogin: Boolean = false,
    val email: Boolean = false) {
    fun belongsWith(other: AutofillField) =
        window == other.window && origin == other.origin && (origin != "" || frame == other.frame)
}

/** The fields that belong together: the one in use, and the nearest others of the same website. */
internal class LoginForm(val focus: AutofillField, val fields: List<AutofillField>) {
    /** A field for a new password gets the old one only when the owner is in it. */
    val password = if (focus.kind == FieldKind.PASSWORD && (focus.focused || !focus.newPassword)) focus
        else nearest(focus, FieldKind.PASSWORD, before = false) { !it.newPassword }
    val user = if (focus.kind == FieldKind.USERNAME) focus
        else certainUser() ?: nearest(password ?: focus, FieldKind.USERNAME, before = true)
            ?: unknownBefore(password ?: fields.firstOrNull { it.kind == FieldKind.PASSWORD })
    /** The one to save: the address for a forgotten password can be in use next to the username of the login. */
    val savedUser = if (user?.neverSaved == true) certainUser() else user
    val otp = if (focus.kind == FieldKind.OTP) focus else nearest(focus, FieldKind.OTP, before = false)

    private fun certainUser() = nearest(password ?: focus, FieldKind.USERNAME, before = true) { !it.neverSaved }

    /** The first one on the side where it usually is, else the nearest one on the other side. */
    private fun nearest(from: AutofillField, kind: FieldKind, before: Boolean, use: (AutofillField) -> Boolean = { true }): AutofillField? {
        val at = fields.indexOf(from)
        fun fits(field: AutofillField) = field.kind == kind && use(field)
        val above = fields.take(at).lastOrNull(::fits)
        val below = fields.drop(at + 1).firstOrNull(::fits)
        return if (before) above ?: below else below ?: above
    }

    private fun unknownBefore(password: AutofillField?) =
        password?.let { fields.take(fields.indexOf(it)).lastOrNull { field -> !field.onlyAsked } }?.takeIf { it.kind == FieldKind.UNKNOWN }
}

internal fun loginForm(fields: List<AutofillField>, manual: Boolean): LoginForm? {
    val focus = fields.firstOrNull { it.focused } ?: fields.firstOrNull { !manual && it.kind != FieldKind.UNKNOWN }
        ?: fields.firstOrNull() ?: return null
    return LoginForm(focus, fields.filter(focus::belongsWith))
}

/** Whether the website itself says that this field takes the name of an account. */
internal fun namedForUser(hints: List<String>, html: Map<String, String>): Boolean =
    (hints + html["autocomplete"].orEmpty().split(' ')).any { it.lowercase(java.util.Locale.ROOT) in USER_HINTS }

private val USER_HINTS = setOf("username", "newusername", "email", "emailaddress")

internal fun namedForNewPassword(hints: List<String>, html: Map<String, String>): Boolean =
    (hints + html["autocomplete"].orEmpty().split(' ')).any { it.equals("new-password", true) || it.equals("newPassword", true) }

/**
 * The logins of [index] that belong to an app or a website, by their id: true for a link to this very app, false for the same
 * website. A link never counts in a [browser]: older versions could save a login for a browser that they did not know, as if
 * it was an app, and it would match every website. On a website that an app shows, [page], a link counts only when the website
 * belongs to the app, which [host] then says, or to the account. Apps also open links of others.
 */
internal fun matchingLogins(index: JSONArray, browser: Boolean, pkg: String?, signature: String?, host: String?,
    subdomainDomains: Set<String>, page: String? = null): Map<String, Boolean> {
    val matches = mutableMapOf<String, Boolean>()
    for (at in 0 until index.length()) {
        val row = index.optJSONObject(at) ?: continue
        val apps = row.optJSONArray("apps")
        val hosts = row.optJSONArray("hosts")
        val ownPage = page == null || host != null || hosts != null && (0 until hosts.length()).any { sameSite(hosts.optString(it), page) }
        val linked = !browser && ownPage && !pkg.isNullOrEmpty() && !signature.isNullOrEmpty() &&
            (listOf(row) + (0 until (apps?.length() ?: 0)).mapNotNull { apps?.optJSONObject(it) })
                .any { it.optString("pkg") == pkg && it.optString("signature") == signature }
        val site = host != null && hosts != null &&
            (0 until hosts.length()).any { matchesAutofillHost(hosts.optString(it), host, subdomainDomains) }
        if (linked || site) matches[row.optString("id")] = linked
    }
    return matches
}
