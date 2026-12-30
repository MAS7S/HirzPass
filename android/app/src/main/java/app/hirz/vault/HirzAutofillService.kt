package app.hirz.vault

import android.app.PendingIntent
import android.app.assist.AssistStructure
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.CancellationSignal
import android.service.autofill.*
import android.text.InputType
import android.view.autofill.AutofillId
import android.view.inputmethod.InlineSuggestionsRequest
import android.widget.RemoteViews
import android.widget.inline.InlinePresentationSpec
import java.security.MessageDigest
import java.util.UUID

// Release signing fingerprints from Google's privileged-browser registry.
internal val browsers: Map<String, Set<String>> = mapOf(
    "com.duckduckgo.mobile.android" to setOf("BB7BB31C573C46A1DA7FC5C528A6ACF432108456FEEC50810C7F33694EB3D2D4"),
    "com.sec.android.app.sbrowser" to setOf("34DF0E7A9F1CF1892E45C056B4973CD81CCF148A4050D11AEA4AC5A65F900A42"),
    "com.sec.android.app.sbrowser.beta" to setOf("34DF0E7A9F1CF1892E45C056B4973CD81CCF148A4050D11AEA4AC5A65F900A42"),
    "com.brave.browser" to setOf("9C2DB70513515FDBFBBC585B3EDF3D7123D4DC67C94FFD306361C1D79BBF18AC"),
    "org.mozilla.firefox" to setOf("A78B62A5165B4494B2FEAD9E76A280D22D937FEE6251AECE599446B2EA319B04"),
    "org.mozilla.firefox_beta" to setOf("A78B62A5165B4494B2FEAD9E76A280D22D937FEE6251AECE599446B2EA319B04"),
    "org.mozilla.fenix" to setOf("5004779088E7F988D5BC5CC5F8798FEBF4F8CD084A1B2A46EFD4C8EE4AEAF211"),
    "com.android.chrome" to setOf("F0FD6C5B410F25CB25C3B53346C8972FAE30F8EE7411DF910480AD6B2D60DB83"),
    "com.chrome.beta" to setOf(
        "DA633D34B69E63AE2103B49D53CE052FC5F7F3C53AB94FDC2A208BDFD14249C",
        "3D7A1223019AA39D9EA0E3436AB7C0896BFB4FB679F4DE5FE7C23F326C8F994A",
    ),
    "com.chrome.dev" to setOf(
        "9044EE5FEE4BBC5E21DD44665431C4EB1F1F71A32716A0BC927BCBB39233CABF",
        "3D7A1223019AA39D9EA0E3436AB7C0896BFB4FB679F4DE5FE7C23F326C8F994A",
    ),
    "com.chrome.canary" to setOf("2019DFA1FB23EFBF70C5BCD1443C5BEAB04F3F2FF4366E9AC1E3457639A24CFC"),
    "com.microsoft.emmx" to setOf("01E1999710A82C2749B4D50C445DC85D670B6136089D0A766A73827C82A1EAC9"),
    "com.opera.browser" to setOf("5D6AFBF87F652AF04647ADA0DF634CF22370900B164B09D50BD23AA2CB5285B8"),
    "com.opera.mini.native" to setOf("57ACBC525F1B2EBD19196CD6F014397CC910FD18841E0AE850FEBC3E1E593FF2"),
)

internal val autofillBrowsers = browsers.keys + setOf("com.microsoft.bing")

internal fun isVerifiedBrowser(pkg: String?, signature: String?): Boolean {
    if (pkg.isNullOrEmpty() || signature.isNullOrEmpty()) return false
    val expected = browsers[pkg] ?: return false
    return expected.any { it.equals(signature, ignoreCase = true) }
}

// Compatibility-mode URL bars are browser chrome, never arbitrary website links.
internal fun parseHttpsUri(value: String?): java.net.URI? = runCatching {
    val text = value?.trim()?.takeIf { it.isNotEmpty() && it.none(Char::isWhitespace) } ?: return null
    if (text.startsWith("http:", ignoreCase = true)) return null
    val uri = java.net.URI(if (text.contains("://")) text else "https://$text")
    if (!uri.scheme.equals("https", ignoreCase = true) || uri.rawUserInfo != null) return null
    val host = uri.host?.lowercase(java.util.Locale.ROOT)?.trimEnd('.') ?: return null
    if (!host.contains('.')) return null
    uri
}.getOrNull()

internal fun compatibilityHost(value: String): String? =
    parseHttpsUri(value)?.host?.lowercase(java.util.Locale.ROOT)?.trimEnd('.')

internal fun resolveWebOrigin(
    domain: String?,
    scheme: String?,
    inherited: String?,
    sdkInt: Int = Build.VERSION.SDK_INT,
): String? {
    if (!scheme.isNullOrBlank() && !scheme.equals("https", ignoreCase = true)) return ""
    if (domain == null) return inherited
    if (domain.isBlank()) return ""
    if (sdkInt >= 28 && !scheme.equals("https", ignoreCase = true)) return ""
    return domain.lowercase(java.util.Locale.ROOT)
}

internal fun resolveAutofillBrowserHost(origin: String?, compatibilityDomain: String?): String? =
    if (origin != null) origin.takeIf { it.isNotBlank() } else compatibilityDomain

internal fun packageDomain(pkg: String, mappings: Map<String, String>): String? = mappings[pkg]

internal enum class FieldKind { USERNAME, PASSWORD, OTP, UNKNOWN }
private data class AutofillField(val id: AutofillId, val kind: FieldKind, val focused: Boolean, val origin: String?, val window: Int, val webInput: Boolean)

internal fun Context.signer(pkg: String): String? {
    val certBytes = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.getPackageInfo(
                    pkg,
                    PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
                )
            } else {
                @Suppress("DEPRECATION")
                packageManager.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES)
            }
            val signingInfo = info.signingInfo
            if (signingInfo == null || signingInfo.hasMultipleSigners()) return null
            signingInfo.apkContentsSigners?.singleOrNull()?.toByteArray()
        } else {
            @Suppress("DEPRECATION")
            packageManager.getPackageInfo(pkg, PackageManager.GET_SIGNATURES).signatures?.singleOrNull()?.toByteArray()
        }
    } catch (_: PackageManager.NameNotFoundException) {
        null
    } ?: return null
    return MessageDigest.getInstance("SHA-256").digest(certBytes).joinToString("") { "%02X".format(it) }
}

internal fun Context.autofillBrandBitmap(image: Int = R.mipmap.ic_launcher): android.graphics.Bitmap {
    val size = (40 * resources.displayMetrics.density).toInt().coerceAtLeast(40)
    val bitmap = android.graphics.Bitmap.createBitmap(size, size, android.graphics.Bitmap.Config.ARGB_8888)
    val icon = requireNotNull(getDrawable(image)).mutate()
    icon.clearColorFilter()
    icon.setBounds(0, 0, size, size)
    icon.draw(android.graphics.Canvas(bitmap))
    return bitmap
}

internal fun Context.presentation(image: Int = R.mipmap.ic_launcher) = RemoteViews(packageName, R.layout.autofill_suggestion).apply {
    setImageViewBitmap(R.id.autofill_brand_icon, autofillBrandBitmap(image))
    setTextViewText(android.R.id.text1, getString(R.string.app_name))
}

class HirzAutofillService : AutofillService() {
    private val packageDomains by lazy {
        resources.getStringArray(R.array.autofill_package_domains).associate {
            it.substringBefore('=') to it.substringAfter('=')
        }
    }

    override fun onSaveRequest(request: SaveRequest, callback: SaveCallback) {
        val state = request.clientState ?: return callback.onFailure(getString(R.string.fill_unlock_first))
        val user = state.getParcelable<AutofillId>("user")
        val pass = state.getParcelable<AutofillId>("pass")
        var username = ""
        var password = ""
        fun read(node: AssistStructure.ViewNode) {
            val value = node.autofillValue
            if (value?.isText == true) {
                if (node.autofillId == user) username = value.textValue.toString()
                if (node.autofillId == pass) password = value.textValue.toString()
            }
            for (i in 0 until node.childCount) read(node.getChildAt(i))
        }
        try {
            val autofill = getSystemService(android.view.autofill.AutofillManager::class.java)
            require(autofill == null || autofill.hasEnabledAutofillServices())
            val target = state.getString("pkg")
            for (context in request.fillContexts) {
                val structure = context.structure
                if (structure.activityComponent?.packageName != target) continue
                for (i in 0 until structure.windowNodeCount) read(structure.getWindowNodeAt(i).rootViewNode)
            }
            require(password.isNotBlank())
            val signature = runCatching { target?.let { signer(it) } }.getOrNull()
            val browser = target != null && isVerifiedBrowser(target, signature)
            val host = state.getString("host")
            if (browser) require(!host.isNullOrBlank())
            val vault = NativeVault(this)
            val expectedProfile = requireNotNull(state.getString("profile"))
            require(vault.profile == expectedProfile)
            val recordId = matchingSavedAccount(vault.index(), username, host,
                target, state.getString("signature"), browser)
            vault.stage(expectedProfile, org.json.JSONObject()
                .put("username", username).put("password", password).put("pkg", target)
                .put("host", host).put("signature", state.getString("signature"))
                .put("browser", browser).apply { if (recordId != null) put("recordId", recordId) })
            callback.onSuccess()
        } catch (_: Exception) { callback.onFailure(getString(R.string.fill_unlock_first)) }
    }

    override fun onFillRequest(request: FillRequest, cancellation: CancellationSignal, callback: FillCallback) {
        val audit = org.json.JSONObject().put("time", System.currentTimeMillis())
            .put("users", 0).put("passwords", 0).put("matches", 0).put("result", "No eligible field")
        val response = try {
            val structure = request.fillContexts.lastOrNull()?.structure
            audit.put("pkg", structure?.activityComponent?.packageName)
            val inline = if (Build.VERSION.SDK_INT >= 30) request.inlineSuggestionsRequest else null
            audit.put("inline", inline != null)
            val manual = request.flags and FillRequest.FLAG_MANUAL_REQUEST != 0
            structure?.let {
                try { buildResponse(it, audit, cancellation, manual, inline, request.clientState) }
                catch (_: Exception) { buildResponse(it, audit, cancellation, manual, inline, request.clientState, searchOnly = true) }
            }
        } catch (_: Exception) {
            audit.put("result", "Unable to read autofill request")
            null
        }
        FillDiagnostics.add(audit)
        if (!cancellation.isCanceled) callback.onSuccess(response)
    }

    private fun buildResponse(structure: AssistStructure, audit: org.json.JSONObject, cancellation: CancellationSignal,
        manual: Boolean, inlineRequest: InlineSuggestionsRequest?, priorState: android.os.Bundle?, searchOnly: Boolean = false): FillResponse? {
        val autofill = getSystemService(android.view.autofill.AutofillManager::class.java)
        if (autofill != null && !autofill.hasEnabledAutofillServices()) return null
        val pkg = structure.activityComponent?.packageName ?: return null
        val signature = runCatching { signer(pkg) }.getOrNull()
        val browser = isVerifiedBrowser(pkg, signature)
        if (pkg == packageName && structure.activityComponent?.className != AutofillTestActivity::class.java.name) return null
        val vault = NativeVault(this)
        val profileId = vault.profile ?: return null
        val fields = mutableListOf<AutofillField>()
        var compatibilityDomain: String? = null
        fun findAddress(node: AssistStructure.ViewNode, insideWeb: Boolean, depth: Int) {
            if (depth > 100 || cancellation.isCanceled) return
            val web = insideWeb || node.className?.contains("WebView", true) == true || node.htmlInfo != null || node.webDomain != null
            if (!web && !node.isFocused && node.visibility == android.view.View.VISIBLE &&
                node.idEntry in setOf("url_bar", "location_bar", "location_bar_edit_text", "location_bar_text",
                    "mozac_browser_toolbar_url_view", "mozac_browser_toolbar_edit_url_view", "search_box")) {
                compatibilityHost(node.text?.toString().orEmpty())?.let { compatibilityDomain = it }
            }
            for (i in 0 until node.childCount) findAddress(node.getChildAt(i), web, depth + 1)
        }
        if (browser) for (i in 0 until structure.windowNodeCount) findAddress(structure.getWindowNodeAt(i).rootViewNode, false, 0)
        val authorized = FillMemory.isAuthorized(profileId)
        val cached = if (authorized) FillMemory.read(profileId) else null
        val unlockedRows = cached?.let { rows -> (0 until rows.length()).map { rows.getJSONObject(it) }.associateBy { it.optString("id") } }
        val vaultOpen = FillVault.isOpen(profileId) && FillMemory.interactive(this)
        // While the vault itself can be opened, an unlocked copy is not enough.
        val locked = !vaultOpen && (!authorized || cached == null || FillVault.replacesCopy(this, profileId))
        var currentWindow = 0
        fun visit(node: AssistStructure.ViewNode, inherited: String?, parentScheme: String?, insideWeb: Boolean, depth: Int) {
            if (depth > 100 || cancellation.isCanceled) return
            val html = node.htmlInfo
            val webInput = insideWeb || node.webDomain != null || html != null || node.className?.contains("WebView", true) == true
            val scheme = if (Build.VERSION.SDK_INT >= 28) node.webScheme ?: parentScheme else parentScheme
            val domain = node.webDomain
            val origin = resolveWebOrigin(domain, scheme, inherited)
            if (html?.tag.equals("iframe", true) && domain.isNullOrBlank()) return
            val attrs = html?.attributes.orEmpty().associate { it.first.lowercase() to it.second.lowercase() }
            val id = node.autofillId
            val description = listOfNotNull(node.idEntry, node.hint, node.contentDescription).joinToString(" ")
            val kind = classifyField(node.autofillHints.orEmpty().toList(), attrs, node.inputType,
                description, true)
            if (id != null && kind != null &&
                (kind == FieldKind.PASSWORD || !excludedInput(node.inputType, attrs, description)) &&
                (node.autofillType == android.view.View.AUTOFILL_TYPE_TEXT ||
                    (html?.tag.equals("input", true) && "readonly" !in attrs && "disabled" !in attrs &&
                        attrs["type"] !in setOf("hidden", "submit", "button", "checkbox", "radio", "file")) ||
                    (node.inputType and InputType.TYPE_MASK_CLASS != 0))) {
                fields.add(AutofillField(id, kind, node.isFocused, origin, currentWindow, webInput))
            }
            for (i in 0 until node.childCount) visit(node.getChildAt(i), origin, scheme, webInput, depth + 1)
        }
        for (i in 0 until structure.windowNodeCount) {
            currentWindow = i
            visit(structure.getWindowNodeAt(i).rootViewNode, null, null, false, 0)
        }
        if (fields.isNotEmpty()) {
            if (fields.any { it.focused && it.kind in listOf(FieldKind.USERNAME, FieldKind.PASSWORD) })
                KeyboardSwitch.activate(this, pkg)
            val focus = fields.firstOrNull { it.focused } ?: fields.firstOrNull { !manual && it.kind != FieldKind.UNKNOWN } ?: fields.first()
            val eligible = fields.filter { it.origin == focus.origin && it.window == focus.window }
            val passwordIndex = eligible.indexOfFirst { it.kind == FieldKind.PASSWORD }
            val previousText = if (passwordIndex > 0) eligible[passwordIndex - 1].takeIf { it.kind == FieldKind.UNKNOWN } else null
            val focusedWebFallback = browser && focus.focused && (focus.webInput || compatibilityDomain != null)
            if (!hasLoginEvidence(eligible.map { it.kind }, focus.kind, manual) && !focusedWebFallback) return null
            val user = (if (focus.kind == FieldKind.USERNAME) focus else
                eligible.singleOrNull { it.kind == FieldKind.USERNAME } ?: previousText)?.id
            val password = (if (focus.kind == FieldKind.PASSWORD) focus else eligible.singleOrNull { it.kind == FieldKind.PASSWORD })?.id
            val otp = (if (focus.kind == FieldKind.OTP) focus else eligible.singleOrNull { it.kind == FieldKind.OTP })?.id
            audit.put("users", eligible.count { it.kind == FieldKind.USERNAME }).put("passwords", eligible.count { it.kind == FieldKind.PASSWORD })
            val candidate = packageDomain(pkg, packageDomains)
            val host = if (browser) resolveAutofillBrowserHost(focus.origin, compatibilityDomain) else candidate
            val response = FillResponse.Builder()
            fun addOption(label: String, recordId: String?, index: Int, image: Int = R.mipmap.ic_launcher) {
                val intent = Intent(this, AutofillAuthActivity::class.java).apply {
                    action = UUID.randomUUID().toString()
                    putExtra("nativeApp", !browser)
                    putExtra("profile", NativeVault(this@HirzAutofillService).profile)
                    putExtra("recordId", recordId)
                    putExtra("responseAuthentication", locked)
                    putExtra("pkg", pkg); putExtra("signature", signature); putExtra("host", host)
                    if (focus.kind == FieldKind.UNKNOWN && user == null && password == null && otp == null) putExtra("unknownId", focus.id)
                    putExtra("usernameId", user); putExtra("passwordId", password); putExtra("otpId", otp)
                }
                val auth = PendingIntent.getActivity(this, actionCode.incrementAndGet(), intent, PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0))
                val menu = presentation(image).apply { setTextViewText(android.R.id.text1, label) }
                val inline = if (Build.VERSION.SDK_INT >= 30 && inlineRequest != null && index < inlineRequest.maxSuggestionCount)
                    runCatching { inlinePresentation(inlineRequest, label, index, recordId == null, image) }.getOrNull() else null
                if (locked) {
                    val ids = listOfNotNull(user, password, otp).ifEmpty { listOf(focus.id) }.toTypedArray()
                    if (Build.VERSION.SDK_INT >= 30 && inline != null)
                        response.setAuthentication(ids, auth.intentSender, menu, inline)
                    else response.setAuthentication(ids, auth.intentSender, menu)
                    return
                }
                val dataset = if (Build.VERSION.SDK_INT >= 33) Dataset.Builder(Presentations.Builder().apply {
                    setMenuPresentation(menu); inline?.let { setInlinePresentation(it) }
                }.build()) else Dataset.Builder(menu).apply { if (Build.VERSION.SDK_INT >= 30 && inline != null) setInlinePresentation(inline) }
                val record = recordId?.takeIf { user != null || password != null || otp != null }?.let { if (vaultOpen) FillVault.login(this, profileId, it) else unlockedRows?.get(it) }
                user?.let { dataset.setValue(it, record?.optString("username")?.let(android.view.autofill.AutofillValue::forText)) }
                password?.let { dataset.setValue(it, record?.optString("password")?.let(android.view.autofill.AutofillValue::forText)) }
                otp?.let { dataset.setValue(it, null) }
                if (focus.kind == FieldKind.UNKNOWN && user == null && password == null && otp == null) dataset.setValue(focus.id, null)
                if (record == null || otp != null) dataset.setAuthentication(auth.intentSender)
                response.addDataset(dataset.build())
            }
            addOption(getString(R.string.autofill_search), null, 0)
            if (searchOnly || locked) return response.build()
            val index = runCatching { NativeVault(this).index(waiting = !vaultOpen) }.getOrElse { org.json.JSONArray() }
            val subdomainDomains = AutofillDomains.subdomainDomains(this)
            val matched = mutableListOf<Pair<Boolean, org.json.JSONObject>>()
            for (i in 0 until index.length()) {
                val row = index.optJSONObject(i) ?: continue
                val domains = row.optJSONArray("hosts")
                val domainMatch = host != null && domains != null && (0 until domains.length()).any {
                    matchesAutofillHost(domains.optString(it), host, subdomainDomains)
                }
                val apps = row.optJSONArray("apps")
                val linked = !browser && signature != null && (
                    (row.optString("pkg") == pkg && row.optString("signature") == signature) ||
                    (apps != null && (0 until apps.length()).any { i ->
                        val app = apps.optJSONObject(i)
                        app?.optString("pkg") == pkg && app?.optString("signature") == signature
                    }))
                if (domainMatch || linked) matched.add(linked to row)
            }
            var position = 1
            for ((_, row) in matched.sortedByDescending { it.first }.take(19)) {
                addOption(row.optString("title"), row.optString("id"), position++, row.badge())
            }
            val profile = NativeVault(this).profile
            if (profile != null && (password != null || user != null) && pkg != packageName) {
                val previousUser = user ?: priorState?.takeIf {
                    it.getString("pkg") == pkg && it.getString("host") == host && it.getString("profile") == profile
                }?.getParcelable<AutofillId>("user")
                val info = if (password != null) SaveInfo.Builder(
                    SaveInfo.SAVE_DATA_TYPE_PASSWORD or SaveInfo.SAVE_DATA_TYPE_USERNAME, arrayOf(password)
                ).apply {
                    previousUser?.let { setOptionalIds(arrayOf(it)) }
                    setFlags(SaveInfo.FLAG_SAVE_ON_ALL_VIEWS_INVISIBLE)
                } else SaveInfo.Builder(SaveInfo.SAVE_DATA_TYPE_USERNAME, arrayOf(requireNotNull(user))).apply {
                    if (Build.VERSION.SDK_INT >= 29) setFlags(SaveInfo.FLAG_DELAY_SAVE)
                }
                response.setSaveInfo(info.build()).setClientState(android.os.Bundle().apply {
                    putString("profile", profile); putString("pkg", pkg); putString("signature", signature)
                    putString("host", host); putParcelable("pass", password); putParcelable("user", previousUser)
                })
            }
            audit.put("host", host?.let { runCatching { com.google.common.net.InternetDomainName.from(it).topPrivateDomain().toString() }.getOrNull() }).put("matches", position - 1).put("result", if (position == 1) "Search available" else "Accounts and search available")
            return response.build()
        }
        return null
    }

    @androidx.annotation.RequiresApi(30)
    private fun inlinePresentation(request: InlineSuggestionsRequest, label: String, index: Int, pinned: Boolean, image: Int): InlinePresentation? {
        val spec = request.inlinePresentationSpecs.let { it.getOrNull(index) ?: it.lastOrNull() } ?: return null
        val settings = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val content = androidx.autofill.inline.v1.InlineSuggestionUi.newContentBuilder(settings)
        if (pinned) {
            content.setStartIcon(android.graphics.drawable.Icon.createWithBitmap(autofillBrandBitmap()))
                .setContentDescription(label)
        } else {
            content.setStartIcon(android.graphics.drawable.Icon.createWithBitmap(autofillBrandBitmap(image))).setTitle(label)
        }
        return InlinePresentation(content.build().slice, spec, pinned)
    }
}

private fun String.containsAny(vararg values: String) = values.any(::contains)

private val actionCode = java.util.concurrent.atomic.AtomicInteger()

internal fun sameSite(first: String, second: String): Boolean {
    fun site(host: String): String? = runCatching {
        val domain = com.google.common.net.InternetDomainName.from(java.net.IDN.toASCII(host))
        if (domain.isUnderPublicSuffix) domain.topPrivateDomain().toString() else null
    }.getOrNull()
    return first.equals(second, true) || site(first)?.let { it == site(second) } == true
}


internal object FillDiagnostics {
    private val recent = java.util.ArrayDeque<org.json.JSONObject>()
    @Synchronized fun add(request: org.json.JSONObject) {
        if (recent.size == 5) recent.removeFirst()
        recent.addLast(request)
    }
    @Synchronized fun snapshot() = org.json.JSONArray(recent.toList())
}

internal fun classifyField(hints: List<String>, html: Map<String, String>, input: Int, description: String, fallback: Boolean): FieldKind? {
    fun keyword(value: String): FieldKind? {
        val text = value.lowercase(java.util.Locale.ROOT)
        return when {
            text.containsAny("one-time-code", "onetimecode", "otp", "verification", "رمز التحقق", "رمز تحقق") -> FieldKind.OTP
            text.containsAny("password", "passwd", "passcode", "كلمة المرور", "كلمة السر") -> FieldKind.PASSWORD
            text.containsAny("username", "user name", "email", "e-mail", "login", "phone", "الهاتف", "البريد", "المستخدم") -> FieldKind.USERNAME
            else -> null
        }
    }
    hints.firstNotNullOfOrNull(::keyword)?.let { return it }
    val variation = input and InputType.TYPE_MASK_VARIATION
    when (input and InputType.TYPE_MASK_CLASS) {
        InputType.TYPE_CLASS_TEXT -> when (variation) {
            InputType.TYPE_TEXT_VARIATION_PASSWORD, InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD,
            InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD -> return FieldKind.PASSWORD
            InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS -> return FieldKind.USERNAME
        }
        InputType.TYPE_CLASS_NUMBER -> if (variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD) return FieldKind.PASSWORD
    }
    listOf("autocomplete", "type", "name", "id", "placeholder", "aria-label").firstNotNullOfOrNull { html[it]?.let(::keyword) }?.let { return it }
    return keyword(description) ?: FieldKind.UNKNOWN.takeIf { fallback }
}


internal fun hasLoginEvidence(kinds: List<FieldKind>, focused: FieldKind, manual: Boolean): Boolean =
    FieldKind.PASSWORD in kinds || focused != FieldKind.UNKNOWN ||
        (manual && kinds.any { it != FieldKind.UNKNOWN })

internal fun excludedInput(input: Int, html: Map<String, String>, description: String): Boolean {
    val textClass = input and InputType.TYPE_MASK_CLASS == InputType.TYPE_CLASS_TEXT
    val variation = input and InputType.TYPE_MASK_VARIATION
    if (textClass && (input and (InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_IME_MULTI_LINE) != 0 ||
            variation in setOf(InputType.TYPE_TEXT_VARIATION_SHORT_MESSAGE, InputType.TYPE_TEXT_VARIATION_LONG_MESSAGE,
                InputType.TYPE_TEXT_VARIATION_URI, InputType.TYPE_TEXT_VARIATION_FILTER))) return true
    if (html["type"] == "search" || html["enterkeyhint"] in setOf("send", "search")) return true
    val words = (description + " " + listOf("name", "id", "placeholder", "aria-label")
        .joinToString(" ") { html[it].orEmpty() }).lowercase(java.util.Locale.ROOT)
    return Regex("""(?:^|[^a-z])(search|chat|message|compose)(?:$|[^a-z])""").containsMatchIn(words) ||
        words.containsAny("بحث", "دردشة", "رسالة")
}

// Updating a saved account requires one unambiguous username and site or signed-app match.
internal fun matchingSavedAccount(index: org.json.JSONArray, username: String, host: String?,
                                  pkg: String?, signature: String?, browser: Boolean): String? {
    if (username.isBlank()) return null
    val matches = (0 until index.length()).mapNotNull { index.optJSONObject(it) }.filter { row ->
        if (!row.optString("login").equals(username.trim(), ignoreCase = true)) return@filter false
        if (browser) {
            val hosts = row.optJSONArray("hosts") ?: return@filter false
            host != null && (0 until hosts.length()).any { sameSite(hosts.optString(it), host) }
        } else {
            val apps = row.optJSONArray("apps") ?: return@filter false
            signature != null && (0 until apps.length()).any { i ->
                val app = apps.optJSONObject(i)
                app != null && app.optString("pkg") == pkg && app.optString("signature") == signature
            }
        }
    }
    return matches.singleOrNull()?.optString("id")?.takeIf { it.isNotBlank() }
}
