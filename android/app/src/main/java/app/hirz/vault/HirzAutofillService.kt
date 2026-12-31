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
    address: String? = null,
): String? {
    if (!scheme.isNullOrBlank() && !scheme.equals("https", ignoreCase = true)) return ""
    if (domain == null) return inherited
    if (domain.isBlank()) return ""
    // Without a scheme only the address bar can say that it is HTTPS, and only about its own website. A frame of another one
    // must not pass for it.
    if (sdkInt >= 28 && !scheme.equals("https", ignoreCase = true) && (address == null || !sameSite(domain, address))) return ""
    return domain.lowercase(java.util.Locale.ROOT)
}

internal fun resolveAutofillBrowserHost(origin: String?, compatibilityDomain: String?): String? =
    if (origin != null) origin.takeIf { it.isNotBlank() } else compatibilityDomain

internal fun packageDomain(pkg: String, mappings: Map<String, String>): String? = mappings[pkg]

internal enum class FieldKind { USERNAME, PASSWORD, OTP, UNKNOWN }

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
                target, state.getString("signature"), browser, state.getString("page"))
            val change = org.json.JSONObject()
                .put("time", System.currentTimeMillis()) // A newer password must win, whichever is saved first.
                .put("username", username).put("password", password).put("pkg", target)
                .put("host", host).put("page", state.getString("page"))
                // A login of another website is saved on its own: no link to the app.
                .put("signature", state.getString("signature").takeIf { state.getString("page") == null || host != null })
                .put("browser", browser).apply { if (recordId != null) put("recordId", recordId) }
            // It is safe from here on, whatever becomes of the rest.
            val login = LoginToSave(expectedProfile, vault.stage(expectedProfile, change), change)
            val question = runCatching { LoginSave.start(this, login) }.getOrNull()
            if (question != null && Build.VERSION.SDK_INT >= 28) callback.onSuccess(question.intentSender) else callback.onSuccess()
        } catch (_: Exception) { callback.onFailure(getString(R.string.fill_unlock_first)) }
    }

    override fun onFillRequest(request: FillRequest, cancellation: CancellationSignal, callback: FillCallback) {
        val audit = org.json.JSONObject().put("time", System.currentTimeMillis())
            .put("matches", 0).put("result", "none")
        val response = try {
            val structure = request.fillContexts.lastOrNull()?.structure
            audit.put("pkg", structure?.activityComponent?.packageName)
            val inline = if (Build.VERSION.SDK_INT >= 30) request.inlineSuggestionsRequest else null
            audit.put("inline", inline != null)
            val manual = request.flags and FillRequest.FLAG_MANUAL_REQUEST != 0
            audit.put("manual", manual)
            // An app that draws its own fields may not say which one is in use. Android knows.
            val inUse = if (Build.VERSION.SDK_INT >= 29) request.fillContexts.lastOrNull()?.focusedId else null
            structure?.let {
                try { buildResponse(it, audit, cancellation, manual, inUse, inline, request.clientState) }
                catch (_: Exception) { buildResponse(it, audit, cancellation, manual, inUse, inline, request.clientState, searchOnly = true) }
            }
        } catch (_: Exception) {
            audit.put("result", "error")
            null
        }
        // Fields of HirzPass itself get no answer, and would push out what the owner looks for.
        if (!cancellation.isCanceled && (audit.optString("pkg") != packageName || audit.optString("result") != "none")) FillDiagnostics.add(audit)
        if (!cancellation.isCanceled) callback.onSuccess(response)
    }

    private fun buildResponse(structure: AssistStructure, audit: org.json.JSONObject, cancellation: CancellationSignal,
        manual: Boolean, inUse: AutofillId?, inlineRequest: InlineSuggestionsRequest?, priorState: android.os.Bundle?, searchOnly: Boolean = false): FillResponse? {
        val autofill = getSystemService(android.view.autofill.AutofillManager::class.java)
        if (autofill != null && !autofill.hasEnabledAutofillServices()) return null
        val pkg = structure.activityComponent?.packageName ?: return null
        val signature = runCatching { signer(pkg) }.getOrNull()
        val browser = isVerifiedBrowser(pkg, signature)
        if (pkg == packageName && structure.activityComponent?.className != AutofillTestActivity::class.java.name) return null
        val vault = NativeVault(this)
        val profileId = vault.profile ?: run {
            audit.put("result", "vault")
            return null
        }
        val pressed = inUse.takeIf { manual }
        val fields = mutableListOf<AutofillField>()
        val personal = mutableListOf<AutofillField>()
        val hiddenPasswords = mutableListOf<AutofillField>()
        var leftOut = 0
        var compatibilityDomain: String? = null
        fun findAddress(node: AssistStructure.ViewNode, insideWeb: Boolean, depth: Int) {
            if (depth > 100 || cancellation.isCanceled) return
            val web = insideWeb || node.className?.contains("WebView", true) == true || node.htmlInfo != null || node.webDomain != null
            if (!web && !node.isFocused && node.visibility == android.view.View.VISIBLE &&
                node.idEntry in browsers[pkg]?.addressBars.orEmpty()) {
                compatibilityHost(node.text?.toString().orEmpty())?.let { compatibilityDomain = it }
            }
            for (i in 0 until node.childCount) findAddress(node.getChildAt(i), web, depth + 1)
        }
        if (browser) for (i in 0 until structure.windowNodeCount) findAddress(structure.getWindowNodeAt(i).rootViewNode, false, 0)
        val vaultOpen = FillVault.isOpen(profileId) && FillMemory.interactive(this)
        val locked = !FillVault.ready(this, profileId)
        // The copy can be open while the vault is not, for example after a passkey. It must not answer for a locked vault.
        val copy = if (locked || vaultOpen) null else FillMemory.read(profileId)
        val unlockedRows = copy?.let { rows -> (0 until rows.length()).map { rows.getJSONObject(it) }.associateBy { it.optString("id") } }
        var currentWindow = 0
        val frames = mutableMapOf<String, Int>()
        fun visit(node: AssistStructure.ViewNode, inherited: String?, parentScheme: String?, insideWeb: Boolean, insideHidden: Boolean,
            parentFrame: Int, insideOwn: Boolean, depth: Int) {
            if (depth > 100 || cancellation.isCanceled) return
            val html = node.htmlInfo
            val hidden = insideHidden || node.visibility != android.view.View.VISIBLE
            val webInput = insideWeb || node.webDomain != null || html != null || node.className?.contains("WebView", true) == true
            val domain = node.webDomain
            // A frame that does not say whose it is gets nothing from the page around it. What is inside can still name itself.
            val nameless = html?.tag.equals("iframe", true) && domain.isNullOrBlank()
            val outerScheme = parentScheme.takeUnless { nameless }
            val named = if (Build.VERSION.SDK_INT >= 28) node.webScheme ?: outerScheme else outerScheme
            // A page that an app brings with it is the app itself. Inside a website it could be anything on this phone.
            val ownPage = !browser && !nameless && inherited == null &&
                (named.equals("file", true) || domain?.lowercase(java.util.Locale.ROOT) in setOf("localhost", "127.0.0.1"))
            val scheme = named.takeUnless { ownPage }
            val origin = if (nameless) "" else if (ownPage) null else resolveWebOrigin(domain, scheme, inherited, address = compatibilityDomain)
            val own = ownPage || insideOwn && origin == null
            // A page inside an app that says nothing about itself, not even that the app brought it, can be anything.
            val unnamed = !browser && html != null && origin == null && !own && Build.VERSION.SDK_INT >= 28
            // What gets no account still belongs together only within one website. A frame without a name is always its own.
            val frame = if (nameless) frames.getOrPut("#${frames.size}") { frames.size + 1 }
                else if (origin == "" && !domain.isNullOrBlank()) frames.getOrPut("$scheme://$domain") { frames.size + 1 }
                else parentFrame
            val attrs = html?.attributes.orEmpty().associate { it.first.lowercase() to it.second.lowercase() }
            val id = node.autofillId
            val description = listOfNotNull(node.idEntry, node.hint, node.contentDescription).joinToString(" ")
            val hints = node.autofillHints.orEmpty().toList()
            val found = classifyField(hints, attrs, node.inputType, description, true)
            val mention = if (found != FieldKind.PASSWORD || markedAsPassword(hints, attrs, node.inputType)) null
                else if (forOtherText(node.inputType, attrs)) Mention.OTHER
                else passwordMention(listOfNotNull(node.idEntry, node.hint, node.contentDescription?.toString()) +
                    html?.attributes.orEmpty().filter { it.first.lowercase() in LABELS }.mapNotNull { it.second })
            val kind = if (mention == Mention.ADDRESS) FieldKind.USERNAME else found
            val focused = node.isFocused || pressed != null && id == pressed
            // The owner asks for this very field. The address bar of a browser stays out: what goes in there is searched for.
            val asked = manual && focused && (!browser || webInput)
            val other = if (mention != null) mention == Mention.OTHER
                else kind != FieldKind.PASSWORD && !namedForUser(hints, attrs) && excludedInput(node.inputType, attrs, description)
            val labels = listOfNotNull(node.idEntry, node.hint, node.contentDescription?.toString()) +
                html?.attributes.orEmpty().filter { it.first.lowercase() in LABELS || it.first == "label" }.mapNotNull { it.second }
            val person = if (kind == null || other) Personal.NO else personalField(hints, attrs, labels, kind)
            if (id != null && kind != null && (!hidden || focused) &&
                (node.autofillType == android.view.View.AUTOFILL_TYPE_TEXT ||
                    (html?.tag.equals("input", true) && "readonly" !in attrs && "disabled" !in attrs &&
                        attrs["type"] !in setOf("hidden", "submit", "button", "checkbox", "radio", "file")) ||
                    (node.inputType and InputType.TYPE_MASK_CLASS != 0))) {
                val apart = other || person == Personal.YES
                val field = AutofillField(id, if (apart) FieldKind.UNKNOWN else kind, focused, if (unnamed) "" else origin, currentWindow,
                    webInput, frame, kind == FieldKind.PASSWORD && namedForNewPassword(hints, attrs), onlyAsked = apart,
                    neverSaved = mention == Mention.ADDRESS, addressPart = if (person == Personal.NO) null else addressPart(hints, attrs, labels),
                    namedUsername = (hints + attrs["autocomplete"].orEmpty().split(' ')).any { it.equals("username", true) || it.equals("newUsername", true) },
                    email = asksForEmail(attrs, labels))
                if (person != Personal.NO) personal.add(field)
                if (apart && !asked) leftOut++ else fields.add(field)
            } else if (id != null && found == FieldKind.PASSWORD) {
                hiddenPasswords.add(AutofillField(id, FieldKind.PASSWORD, false, if (unnamed) "" else origin, currentWindow, webInput, frame, false))
            }
            for (i in 0 until node.childCount) visit(node.getChildAt(i), origin, scheme, webInput, hidden, frame, own, depth + 1)
        }
        for (i in 0 until structure.windowNodeCount) {
            currentWindow = i
            visit(structure.getWindowNodeAt(i).rootViewNode, null, null, insideWeb = false, insideHidden = false, parentFrame = 0, insideOwn = false, depth = 0)
        }
        // The app can still call another field focused.
        if (pressed != null && fields.any { it.id == pressed }) fields.replaceAll { it.copy(focused = it.id == pressed) }
        fun count(kind: FieldKind) = fields.count { it.kind == kind }
        audit.put("users", count(FieldKind.USERNAME)).put("passwords", count(FieldKind.PASSWORD)).put("codes", count(FieldKind.OTP))
            .put("unclear", count(FieldKind.UNKNOWN) + leftOut).put("result", if (fields.isEmpty() && leftOut == 0) "none" else "unclear")
        loginForm(fields, manual)?.let { form ->
            val focus = form.focus
            val eligible = form.fields
            // An address or the data of a card, without a password: what is not clear there is no login either.
            val aboutPerson = eligible.none { it.kind == FieldKind.PASSWORD } && personal.any(focus::belongsWith)
            val focusedWebFallback = browser && focus.focused && (focus.webInput || compatibilityDomain != null) && !aboutPerson
            val asked = manual && focus.focused && (!browser || focus.webInput)
            // The email and the phone number of an address are no login. In doubt it is one: with a password or a code, also a hidden
            // one that comes in the next step, where the website itself speaks of a username, or with two emails, such as a login above
            // a newsletter that asks for a name.
            val address = !asked && eligible.none { it.kind == FieldKind.PASSWORD || it.kind == FieldKind.OTP || it.namedUsername } &&
                hiddenPasswords.none(focus::belongsWith) && eligible.count { it.email } < 2 &&
                isAddress(personal.filter(focus::belongsWith).mapNotNull { it.addressPart }.toSet())
            if (!address && fields.any { it.focused && it.kind in listOf(FieldKind.USERNAME, FieldKind.PASSWORD) })
                KeyboardSwitch.activate(this, pkg)
            if (!asked && !hasLoginEvidence(eligible.map { it.kind }, focus.kind, manual) && !focusedWebFallback) return null
            val user = form.user?.id
            val password = form.password?.id
            val otp = form.otp?.id
            // Then the owner says which value goes into the field.
            val asksValue = user == null && password == null && otp == null || asked && focus.id !in listOf(user, password, otp)
            val candidate = packageDomain(pkg, packageDomains)
            // A page without HTTPS, or a frame that does not say whose it is, is not the app around it either.
            val unknownSite = focus.origin == ""
            // The website that an app shows. It gets the accounts of the app only when it is the website of the app.
            val page = focus.origin.takeUnless { browser || unknownSite }
            val host = if (browser) resolveAutofillBrowserHost(focus.origin, compatibilityDomain)
                else candidate?.takeUnless { unknownSite || page != null && !sameSite(page, it) }
            val app = signature.takeUnless { unknownSite }
            // Known only by its package name, which another app could use too. The owner confirms it once, in the window.
            val newApp = !browser && host != null && !AutofillDomains.isConfirmedApp(this, profileId, pkg, app)
            val response = FillResponse.Builder()
            // [place] is the one above the keyboard, or null when there is none for it. With [asks], the login waits for the window.
            fun addOption(label: String, recordId: String?, place: Int?, image: Int = R.mipmap.ic_launcher, asks: Boolean = false): Boolean {
                val intent = Intent(this, AutofillAuthActivity::class.java).apply {
                    action = UUID.randomUUID().toString()
                    putExtra("nativeApp", !browser)
                    putExtra("profile", NativeVault(this@HirzAutofillService).profile)
                    putExtra("recordId", recordId)
                    putExtra("pkg", pkg); putExtra("signature", app); putExtra("host", host); putExtra("page", page)
                    if (asksValue) putExtra("unknownId", focus.id)
                    else { putExtra("usernameId", user); putExtra("passwordId", password); putExtra("otpId", otp) }
                }
                val auth = PendingIntent.getActivity(this, actionCode.incrementAndGet(), intent, PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0))
                val menu = presentation(image).apply { setTextViewText(android.R.id.text1, label) }
                val inline = if (Build.VERSION.SDK_INT >= 30 && inlineRequest != null && place != null)
                    runCatching { inlinePresentation(inlineRequest, label, place, recordId == null, image) }.getOrNull() else null
                val dataset = if (Build.VERSION.SDK_INT >= 33) Dataset.Builder(Presentations.Builder().apply {
                    setMenuPresentation(menu); inline?.let { setInlinePresentation(it) }
                }.build()) else Dataset.Builder(menu).apply { if (Build.VERSION.SDK_INT >= 30 && inline != null) setInlinePresentation(inline) }
                val record = recordId?.takeUnless { asksValue }?.let { if (vaultOpen) FillVault.login(this, profileId, it) else unlockedRows?.get(it) }
                // A code is made at the tap, so that it is never an old one. That needs the window, but no unlocking.
                val code = !asksValue && otp != null && (record == null || totp(record.optString("totp")) != null)
                if (record != null && !code && user == null && password == null) return false
                val given = record.takeUnless { asks }
                fun set(id: AutofillId, value: String?) {
                    val text = value?.let(android.view.autofill.AutofillValue::forText)
                    // Android hides an option without a value as soon as the field has some text. A locked vault and a new app stay offered.
                    if ((locked || asks) && Build.VERSION.SDK_INT >= 28) dataset.setValue(id, text, ANY_TEXT) else dataset.setValue(id, text)
                }
                if (asksValue) set(focus.id, null) else {
                    user?.let { set(it, given?.optString("username")) }
                    password?.let { set(it, given?.optString("password")) }
                    otp?.takeIf { code }?.let { set(it, null) }
                }
                if (locked || given == null || code) dataset.setAuthentication(auth.intentSender)
                response.addDataset(dataset.build())
                return true
            }
            // The names can be read while the vault is locked. Once the vault itself is asked, only what it has can be filled.
            val index = if (searchOnly) org.json.JSONArray() else
                runCatching { vault.index(waiting = !vaultOpen && !FillVault.replacesCopy(this, profileId)) }.getOrElse { org.json.JSONArray() }
            val matches = matchingLogins(index, browser, pkg, app, host, AutofillDomains.subdomainDomains(this), page)
            val rows = (0 until index.length()).mapNotNull { index.optJSONObject(it) }.filter { it.optString("id") in matches }
                .sortedByDescending { matches[it.optString("id")] }
            // The search comes last and always has its place above the keyboard.
            val last = if (Build.VERSION.SDK_INT >= 30 && inlineRequest != null) inlineRequest.maxSuggestionCount - 1 else -1
            var offered = 0
            for (row in rows) {
                if (address || offered == 19) break
                val asks = newApp && matches[row.optString("id")] == false
                if (addOption(row.optString("title"), row.optString("id"), offered.takeIf { it < last }, row.badge(), asks)) offered++
            }
            if (!address) addOption(getString(R.string.autofill_search), null, minOf(offered, last).takeIf { it >= 0 })
            var saves = false
            val profile = NativeVault(this).profile
            // A field for a new password is not named before the owner is in it: Android would not ask again for it, and offer nothing there.
            // What the owner types on another website inside an app is no login of that app.
            val otherSite = !browser && candidate != null && host == null
            val savedUser = form.savedUser?.id
            if (!searchOnly && !locked && !otherSite && profile != null && (password != null || savedUser != null) && pkg != packageName) {
                val previousUser = savedUser ?: priorState?.takeIf {
                    it.getString("pkg") == pkg && it.getString("profile") == profile &&
                        sameStep(it.getString("host"), host) && (host != null || sameStep(it.getString("page"), page))
                }?.getParcelable<AutofillId>("user")
                val info = if (password != null) SaveInfo.Builder(
                    SaveInfo.SAVE_DATA_TYPE_PASSWORD or SaveInfo.SAVE_DATA_TYPE_USERNAME, arrayOf(password)
                ).apply {
                    previousUser?.let { setOptionalIds(arrayOf(it)) }
                    setFlags(SaveInfo.FLAG_SAVE_ON_ALL_VIEWS_INVISIBLE)
                } else SaveInfo.Builder(SaveInfo.SAVE_DATA_TYPE_USERNAME, arrayOf(requireNotNull(savedUser))).apply {
                    if (Build.VERSION.SDK_INT >= 29) setFlags(SaveInfo.FLAG_DELAY_SAVE)
                }
                saves = true // A new account can ask for the password on its next page, and then needs the email of this one.
                response.setSaveInfo(info.build()).setClientState(android.os.Bundle().apply {
                    putString("profile", profile); putString("pkg", pkg)
                    putString("signature", app)
                    putString("host", host); putString("page", page); putParcelable("pass", password); putParcelable("user", previousUser)
                })
            }
            audit.put("host", host?.let { runCatching { com.google.common.net.InternetDomainName.from(it).topPrivateDomain().toString() }.getOrNull() }).put("matches", offered).put("result", when {
                // Android shows an option only at the fields that it is for.
                inUse != null && inUse !in (if (asksValue) listOf(focus.id) else listOf(user, password, otp)) -> "elsewhere"
                address -> "unclear"
                offered == 0 -> "search"
                else -> "accounts"
            })
            return if (address && !saves) null else response.build()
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

private val ANY_TEXT = java.util.regex.Pattern.compile("(?s).*")

private val actionCode = java.util.concurrent.atomic.AtomicInteger()

internal fun sameSite(first: String, second: String): Boolean {
    fun site(host: String): String? = runCatching {
        val domain = com.google.common.net.InternetDomainName.from(java.net.IDN.toASCII(host))
        if (domain.isUnderPublicSuffix) domain.topPrivateDomain().toString() else null
    }.getOrNull()
    return first.equals(second, true) || site(first)?.let { it == site(second) } == true
}


/** The last requests of Android, only in memory: which app asked, the kinds of its fields and the answer, never what a field holds. */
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
        // Without the space, forgotPassword has an "otp" in it.
        val text = value.lowercase(java.util.Locale.ROOT).replace("forgotpass", "forgot pass")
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


private val LABELS = setOf("name", "id", "placeholder", "aria-label")

/** Whether the field hides its text, or its app or website says that it is for a password. A name or a label only mentions one. */
internal fun markedAsPassword(hints: List<String>, html: Map<String, String>, input: Int): Boolean =
    classifyField(hints, html.filterKeys { it == "autocomplete" || it == "type" }, input, "", false) == FieldKind.PASSWORD

/** Many lines say nothing here: a plain text field of Android has them unless the app says otherwise. */
private fun forOtherText(input: Int, html: Map<String, String>) = html["type"] == "search" ||
    input and InputType.TYPE_MASK_CLASS == InputType.TYPE_CLASS_TEXT && input and InputType.TYPE_MASK_VARIATION in OTHER_VARIATIONS

internal fun hasLoginEvidence(kinds: List<FieldKind>, focused: FieldKind, manual: Boolean): Boolean =
    FieldKind.PASSWORD in kinds || focused != FieldKind.UNKNOWN ||
        (manual && kinds.any { it != FieldKind.UNKNOWN })

private val OTHER_VARIATIONS = setOf(InputType.TYPE_TEXT_VARIATION_SHORT_MESSAGE, InputType.TYPE_TEXT_VARIATION_LONG_MESSAGE,
    InputType.TYPE_TEXT_VARIATION_URI, InputType.TYPE_TEXT_VARIATION_FILTER)

internal fun excludedInput(input: Int, html: Map<String, String>, description: String): Boolean {
    val textClass = input and InputType.TYPE_MASK_CLASS == InputType.TYPE_CLASS_TEXT
    val variation = input and InputType.TYPE_MASK_VARIATION
    if (textClass && (input and (InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_IME_MULTI_LINE) != 0 ||
            variation in OTHER_VARIATIONS)) return true
    if (html["type"] == "search" || html["enterkeyhint"] in setOf("send", "search")) return true
    val words = (description + " " + listOf("name", "id", "placeholder", "aria-label")
        .joinToString(" ") { html[it].orEmpty() }).lowercase(java.util.Locale.ROOT)
    return Regex("""(?:^|[^a-z])(search|chat|message|compose)(?:$|[^a-z])""").containsMatchIn(words) ||
        words.containsAny("بحث", "دردشة", "رسالة")
}

/** Whether two steps of a login are in the same place. Many websites ask for the password on another subdomain. */
private fun sameStep(before: String?, now: String?) = if (before == null || now == null) before == now else sameSite(before, now)

// Updating a saved account requires one unambiguous username and site or signed-app match. On a [page] inside an app, the account
// must be of that website too, or on the website of the app itself ([host]) of none: then it was saved in the app.
internal fun matchingSavedAccount(index: org.json.JSONArray, username: String, host: String?,
                                  pkg: String?, signature: String?, browser: Boolean, page: String? = null): String? {
    if (username.isBlank()) return null
    val matches = (0 until index.length()).mapNotNull { index.optJSONObject(it) }.filter { row ->
        if (!row.optString("login").equals(username.trim(), ignoreCase = true)) return@filter false
        if (browser) {
            val hosts = row.optJSONArray("hosts") ?: return@filter false
            host != null && (0 until hosts.length()).any { sameSite(hosts.optString(it), host) }
        } else {
            val apps = row.optJSONArray("apps") ?: return@filter false
            val hosts = row.optJSONArray("hosts") ?: org.json.JSONArray()
            if (page != null && (0 until hosts.length()).none { sameSite(hosts.optString(it), page) } && (host == null || hosts.length() > 0))
                return@filter false
            signature != null && (0 until apps.length()).any { i ->
                val app = apps.optJSONObject(i)
                app != null && app.optString("pkg") == pkg && app.optString("signature") == signature
            }
        }
    }
    return matches.singleOrNull()?.optString("id")?.takeIf { it.isNotBlank() }
}
