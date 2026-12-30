package app.hirz.vault

import android.accessibilityservice.AccessibilityService
import android.content.*
import android.content.pm.PackageManager
import android.provider.Settings
import android.text.InputType
import android.view.accessibility.AccessibilityEvent
import android.view.inputmethod.InputMethodManager

internal fun normalizeHttpsPage(address: String?): String? {
    val uri = parseHttpsUri(address) ?: return null
    val host = uri.host?.lowercase(java.util.Locale.ROOT)?.trimEnd('.') ?: return null
    return host + uri.rawPath.orEmpty().ifEmpty { "/" }
}

internal fun isFillBothPostDelayValid(
    sameWindowPackage: Boolean,
    refreshed: Boolean,
    nodePackage: String?,
    targetPackage: String,
    visible: Boolean,
    editable: Boolean,
    isPassword: Boolean,
    requireHostMatch: Boolean,
    initialHost: String?,
    currentHost: String?,
): Boolean {
    if (!sameWindowPackage || !refreshed) return false
    if (nodePackage != targetPackage || !visible || !editable || !isPassword) return false
    if (requireHostMatch) {
        if (initialHost.isNullOrBlank() || currentHost.isNullOrBlank()) return false
        if (!currentHost.equals(initialHost, ignoreCase = true)) return false
    }
    return true
}

internal object KeyboardSwitch {
    const val PREFERENCES = "keyboard_settings"
    const val RETURN_AFTER_FILL = "return_after_fill"
    const val ENABLE_AUTOMATIC_SWITCHING = "enable_automatic_keyboard_switching"
    private var previous: String? = null
    private val manualOverride = ManualKeyboardOverride()
    fun automaticEnabled(context: Context) = preferences(context).getBoolean(ENABLE_AUTOMATIC_SWITCHING, true)
    fun returnsAfterFill(context: Context) = preferences(context).getBoolean(RETURN_AFTER_FILL, false)
    fun setAutomatic(context: Context, enabled: Boolean) {
        preferences(context).edit().putBoolean(ENABLE_AUTOMATIC_SWITCHING, enabled).apply()
        ComponentExposure.syncLoginFocusService(context)
        if (!enabled) restore(context)
    }
    fun setReturnAfterFill(context: Context, enabled: Boolean) =
        preferences(context).edit().putBoolean(RETURN_AFTER_FILL, enabled).apply()
    private fun preferences(context: Context) = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    fun granted(context: Context) = context.checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS") == PackageManager.PERMISSION_GRANTED
    fun activate(context: Context, editorPackage: String) {
        if (manualOverride.blocks(editorPackage) || !automaticEnabled(context) || !granted(context) ||
            NativeVault.activeProfile(context) == null) return
        val own = ComponentName(context, HirzKeyboardService::class.java).flattenToShortString()
        val current = Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
        val enabled = context.getSystemService(InputMethodManager::class.java).enabledInputMethodList.any { it.id == own }
        if (!enabled || current == own) return
        previous = current
        runCatching { Settings.Secure.putString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD, own) }
    }
    fun leaveHirz(context: Context, editorPackage: String?, page: String?): Boolean {
        manualOverride.pause(editorPackage, page)
        return restore(context)
    }

    fun onForegroundApp(pkg: String) = manualOverride.onForegroundApp(pkg)
    fun pausedIn(pkg: String) = manualOverride.blocks(pkg)
    fun onBrowserPage(pkg: String, page: String?, reloaded: Boolean) = manualOverride.onBrowserPage(pkg, page, reloaded)

    fun restore(context: Context): Boolean {
        val id = previous ?: return false
        if (!granted(context)) return false
        val own = ComponentName(context, HirzKeyboardService::class.java).flattenToShortString()
        if (Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD) != own) {
            previous = null
            return false
        }
        val restored = runCatching {
            Settings.Secure.putString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD, id)
        }.getOrDefault(false)
        if (restored) previous = null
        return restored
    }
}

internal class ManualKeyboardOverride {
    private var pkg: String? = null
    private var page: String? = null

    fun pause(editorPackage: String?, browserPage: String? = null) {
        pkg = editorPackage
        page = browserPage
    }

    fun blocks(editorPackage: String) = pkg == editorPackage

    fun onForegroundApp(editorPackage: String) {
        if (pkg != editorPackage) pause(null)
    }

    fun onBrowserPage(editorPackage: String, currentPage: String?, reloaded: Boolean = false) {
        if (!blocks(editorPackage)) return
        if (reloaded || (page != null && currentPage != null && page != currentPage)) pause(null)
        else if (page == null) page = currentPage
    }
}
open class LoginFocusService : AccessibilityService() {
    private val settingsListener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == KeyboardSwitch.ENABLE_AUTOMATIC_SWITCHING) {
            ComponentExposure.syncLoginFocusService(this)
            if (!KeyboardSwitch.automaticEnabled(this)) {
                KeyboardSwitch.restore(this)
            }
        }
    }
    private val keyboardPreferences by lazy {
        getSharedPreferences(KeyboardSwitch.PREFERENCES, MODE_PRIVATE)
    }
    companion object {
        /** The website in a browser changed, or this service started or stopped. */
        var onPageChanged: (() -> Unit)? = null
        var active: LoginFocusService? = null
            private set
    }
    override fun onServiceConnected() {
        super.onServiceConnected()
        active = this
        keyboardPreferences.registerOnSharedPreferenceChangeListener(settingsListener)
        if (!KeyboardSwitch.automaticEnabled(this)) {
            KeyboardSwitch.restore(this)
            ComponentExposure.syncLoginFocusService(this)
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.N) disableSelf()
        }
        onPageChanged?.invoke()
    }

    private fun password(node: android.view.accessibility.AccessibilityNodeInfo): Boolean {
        return node.isPassword || keyboardPasswordField(node.inputType)
    }

    private fun focusedPassword(node: android.view.accessibility.AccessibilityNodeInfo) =
        password(node) || keyboardPasswordField(node.inputType, labels(node))
    private fun fields(root: android.view.accessibility.AccessibilityNodeInfo): List<android.view.accessibility.AccessibilityNodeInfo> {
        val result = mutableListOf<android.view.accessibility.AccessibilityNodeInfo>()
        fun walk(node: android.view.accessibility.AccessibilityNodeInfo, depth: Int) {
            if (depth > 60) { node.recycle(); return }
            if (node.isEditable && node.isVisibleToUser) result.add(node)
            for (i in 0 until node.childCount) node.getChild(i)?.let { walk(it, depth + 1) }
            if (node !in result) node.recycle()
        }
        walk(root, 0)
        return result
    }

    /** Open only for tests, which cannot sign like a browser. */
    internal open fun verifiedBrowserPackage(pkg: String?): Boolean {
        if (pkg == null || pkg !in browsers) return false
        // A page sends many events a second, and reading a signature is slow.
        val now = android.os.SystemClock.elapsedRealtime()
        checkedBrowser?.let { (checked, verified, time) -> if (checked == pkg && now - time < 5000) return verified }
        return isVerifiedBrowser(pkg, runCatching { signer(pkg) }.getOrNull()).also { checkedBrowser = Triple(pkg, it, now) }
    }
    private var checkedBrowser: Triple<String, Boolean, Long>? = null

    fun fillBoth(
        pkg: String,
        username: String,
        secret: String,
        expectedHost: String? = null,
        complete: () -> Unit,
    ): Boolean {
        val verifiedBrowser = verifiedBrowserPackage(pkg)
        val shownHost = if (verifiedBrowser) browserHost(pkg) else null
        val initialHost = expectedHost ?: shownHost
        // The user name already goes to the page, so its website has to be the right one before that.
        if (verifiedBrowser && (initialHost == null || !initialHost.equals(shownHost, ignoreCase = true))) return false
        val root = typedWindow(pkg) ?: return false
        val window = root.windowId
        val entries = fields(root)
        val pass = entries.firstOrNull { password(it) }
        val user = pass?.let { entries.take(entries.indexOf(it)).lastOrNull { node -> !password(node) } }
        // In an app the keyboard only knows that the field in use is no web page. The others can still be on one.
        if (user == null || pass == null || !pass.isVisibleToUser || !pass.isEditable || !password(pass) ||
            !verifiedBrowser && (inWebContent(user, 200) || inWebContent(pass, 200))) {
            entries.forEach { it.recycle() }
            return false
        }
        fun write(node: android.view.accessibility.AccessibilityNodeInfo, value: String) =
            node.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,
                android.os.Bundle().apply { putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value) })
        if (!write(user, username)) { entries.forEach { it.recycle() }; return false }
        android.os.Handler(mainLooper).postDelayed({
            try {
                val current = typedWindow(pkg)
                val sameWindow = current != null && current.windowId == window
                current?.recycle()
                val refreshed = pass.refresh()
                val currentHost = if (verifiedBrowser || initialHost != null) browserHost(pkg) else null
                val validAfterDelay = isFillBothPostDelayValid(
                    sameWindowPackage = sameWindow,
                    refreshed = refreshed,
                    nodePackage = pass.packageName?.toString(),
                    targetPackage = pkg,
                    visible = pass.isVisibleToUser,
                    editable = pass.isEditable,
                    isPassword = password(pass),
                    requireHostMatch = verifiedBrowser || initialHost != null,
                    initialHost = initialHost,
                    currentHost = currentHost,
                )
                if (validAfterDelay && write(pass, secret)) complete()
            } finally { entries.forEach { it.recycle() } }
        }, 150)
        return true
    }

    private fun <T> withFocusedEditor(pkg: String, action: (android.view.accessibility.AccessibilityNodeInfo) -> T?): T? {
        val root = typedWindow(pkg) ?: return null
        try {
            val field = root.findFocus(android.view.accessibility.AccessibilityNodeInfo.FOCUS_INPUT) ?: return null
            try {
                if (!field.isFocused || !field.isVisibleToUser || !field.isEditable || field.packageName?.toString() != pkg) return null
                return action(field)
            } finally { field.recycle() }
        } finally { root.recycle() }
    }

    /** Whether the field in use of an app is on a web page. Null while nobody knows, for example under a window that hides it. */
    fun inWebPage(pkg: String): Boolean? {
        val root = windowsOf(pkg).run { others.forEach { it.recycle() }; typed } ?: return null
        try {
            // Some apps draw their fields themselves and name none. Without any page in the window it is the app.
            val field = root.findFocus(android.view.accessibility.AccessibilityNodeInfo.FOCUS_INPUT)
                ?: return if (mayShowPage(root)) null else false
            // Apps can nest their own views deeper than any toolbar of a browser.
            try { return inWebContent(field, 200) } finally { field.recycle() }
        } finally { root.recycle() }
    }

    private fun mayShowPage(root: android.view.accessibility.AccessibilityNodeInfo): Boolean {
        var visited = 0
        fun search(node: android.view.accessibility.AccessibilityNodeInfo, depth: Int): Boolean {
            if (isWebContent(node) || ++visited > 500 || depth > 200) return true
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: return true // Android could not read it, so it may be a page.
                try { if (search(child, depth + 1)) return true } finally { child.recycle() }
            }
            return false
        }
        return search(root, 0)
    }

    fun focusedPasswordField(pkg: String): Boolean = withFocusedEditor(pkg) { focusedPassword(it) } == true

    fun fillFocused(pkg: String, value: String, requirePassword: Boolean = false): Boolean =
        withFocusedEditor(pkg) { field ->
            if (requirePassword && !focusedPassword(field)) return@withFocusedEditor false
            field.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,
                android.os.Bundle().apply {
                    putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
                })
        } == true

    private val detectionHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private var detectionPending = false
    private var restorePending = false
    private var eventPackage: String? = null
    private var changedBrowser: String? = null
    private val restoreKeyboard = Runnable {
        restorePending = false
        KeyboardSwitch.restore(this)
    }
    private val detectFocused = Runnable {
        detectionPending = false
        val pkg = eventPackage
        if (pkg != null) updateManualOverride(pkg, null)
        // The last event can be from another app, such as the status bar.
        changedBrowser?.let(::noticePage)
        changedBrowser = null
        if (pkg != null && samsung(pkg)) inspectSamsung(pkg, null, false) else inspectFocus(null)
    }

    private fun cancelRestore() {
        detectionHandler.removeCallbacks(restoreKeyboard)
        restorePending = false
    }

    private fun scheduleRestore() {
        // Do not reset the deadline on every WebView content event.
        if (!restorePending) {
            restorePending = true
            detectionHandler.postDelayed(restoreKeyboard, 650)
        }
    }

    private fun inputNode(node: android.view.accessibility.AccessibilityNodeInfo): Boolean =
        node.isVisibleToUser && (node.isPassword || node.isEditable || node.inputType != 0 ||
            node.actionList.any { it.id == android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT })

    private fun labels(node: android.view.accessibility.AccessibilityNodeInfo): String =
        listOf(node.hintText, node.contentDescription, node.viewIdResourceName,
            node.labeledBy?.let { label -> try { label.text?.toString() } finally { label.recycle() } })
            .filterNotNull().joinToString(" ").lowercase(java.util.Locale.ROOT)

    private fun nearbyLabels(node: android.view.accessibility.AccessibilityNodeInfo): String {
        val parent = node.parent ?: return ""
        try {
            val result = StringBuilder(labels(parent))
            // Only the immediate preceding sibling: avoid unrelated form text and entered values.
            var previous: android.view.accessibility.AccessibilityNodeInfo? = null
            try {
                for (i in 0 until minOf(parent.childCount, 100)) {
                    val child = parent.getChild(i) ?: continue
                    if (child == node) {
                        child.recycle()
                        previous?.takeUnless { inputNode(it) }?.let {
                            result.append(' ').append(labels(it)).append(' ').append(it.text?.toString().orEmpty())
                        }
                        break
                    }
                    previous?.recycle()
                    previous = child
                }
            } finally { previous?.recycle() }
            return result.toString().lowercase(java.util.Locale.ROOT)
        } finally { parent.recycle() }
    }

    private fun samsung(pkg: String?) = pkg?.contains("sbrowser") == true

    /** The windows of one app: the one that the owner types in, if it is known, and the others. */
    private class AppWindows(val typed: android.view.accessibility.AccessibilityNodeInfo?,
        val others: List<android.view.accessibility.AccessibilityNodeInfo>) {
        val all = listOfNotNull(typed) + others
    }

    /**
     * The windows of the browser [pkg] on every screen. The keyboard, or a window on top of the browser, can be the active
     * window, so the window with the input focus comes first. Where the two name different windows of the browser, nobody knows
     * where the owner types. A window on top can also take the focus while the owner still types in the browser: the autofill
     * list of Android does. Android hangs that list on the window it belongs to, so that one counts. Where a window on top
     * belongs to none, the browser is only known when it has a single window.
     */
    private fun windowsOf(pkg: String): AppWindows {
        val open = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R)
            windowsOnAllDisplays.let { screens -> (0 until screens.size()).flatMap { screens.valueAt(it) } } else windows
        fun own(root: android.view.accessibility.AccessibilityNodeInfo?) =
            root?.takeIf { (it.packageName?.toString() == pkg).also { own -> if (!own) it.recycle() } }
        val focused = mutableListOf<android.view.accessibility.AccessibilityNodeInfo>()
        val others = mutableListOf<android.view.accessibility.AccessibilityNodeInfo>()
        var unknownFocus = false
        // Before Android 11 only the windows of the main screen are listed.
        var unknownWindow = android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.R &&
            getSystemService(android.hardware.display.DisplayManager::class.java).displays.size > 1
        // The window under a list, or the list itself where it hangs on none.
        fun under(list: android.view.accessibility.AccessibilityWindowInfo): Int {
            var id = list.id
            var parent = list.parent
            while (parent != null) {
                id = parent.id
                parent = parent.parent.also { _ -> parent?.recycle() }
            }
            return id
        }
        try {
            val roots = open.map { it to it.root }
            val inUse = roots.filter { it.first.isFocused }
                .map { (window, root) -> if (root?.packageName?.toString() == pkg) window.id else under(window) }.toSet()
            for ((window, root) in roots) {
                if (root == null) {
                    if (window.id in inUse) unknownFocus = true
                    if (window.type == android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) unknownWindow = true
                    continue
                }
                own(root)?.let { (if (window.id in inUse) focused else others) += it }
            }
        } finally { open.forEach { it.recycle() } }
        val active = own(rootInActiveWindow)
        if (active == null && focused.isEmpty())
            return if (!unknownFocus && !unknownWindow && others.size == 1) AppWindows(others.single(), emptyList()) else AppWindows(null, others)
        if (unknownFocus && active == null) return AppWindows(null, focused + others)
        // With several screens, each can have its own window with the focus.
        val only = focused.singleOrNull() ?: return AppWindows(active, (focused + others).filter { root ->
            (active == null || root.windowId != active.windowId).also { if (!it) root.recycle() }
        })
        if (active != null && active.windowId != only.windowId) return AppWindows(null, others + only + active)
        active?.recycle()
        return AppWindows(only, others)
    }

    /** The website is read from this window, and only this one is filled. */
    private fun typedWindow(pkg: String): android.view.accessibility.AccessibilityNodeInfo? {
        if (verifiedBrowserPackage(pkg)) return windowsOf(pkg).run { others.forEach { it.recycle() }; typed }
        return rootInActiveWindow?.takeIf { (it.packageName?.toString() == pkg).also { own -> if (!own) it.recycle() } }
    }

    private fun pageAddress(pkg: String): String? {
        if (!verifiedBrowserPackage(pkg)) return null
        val windows = windowsOf(pkg)
        try { return browsers.getValue(pkg).address(pkg, windows.typed, windows.others) } finally { windows.all.forEach { it.recycle() } }
    }

    fun browserPage(pkg: String): String? = normalizeHttpsPage(pageAddress(pkg))
    fun browserHost(pkg: String): String? = pageAddress(pkg)?.let(::compatibilityHost)

    /** What the keyboard, or [noticePage], read last. */
    private var lastPage: Pair<String, BrowserPage>? = null

    /** For the keyboard. A page, or a window, that differs from what it read here is news for it. */
    internal fun readPage(pkg: String): BrowserPage = pageInUse(pkg).also { lastPage = pkg to it }

    internal fun pageInUse(pkg: String): BrowserPage {
        if (!verifiedBrowserPackage(pkg)) return BrowserPage(null, null, null)
        val browser = browsers.getValue(pkg)
        val windows = windowsOf(pkg)
        try {
            val shown = windows.typed?.let { browser.shown(pkg, it) }?.let(::compatibilityHost)
            return BrowserPage(shown?.takeIf { browser.agree(pkg, it, windows.others) }, shown, windows.typed?.windowId)
        } finally { windows.all.forEach { it.recycle() } }
    }

    internal fun noticePage(pkg: String) {
        if (onPageChanged == null) { lastPage = null; return }
        if (!verifiedBrowserPackage(pkg)) return
        val page = pkg to pageInUse(pkg)
        if (page == lastPage) return
        lastPage = page
        onPageChanged?.invoke()
    }

    private fun updateManualOverride(pkg: String, clicked: android.view.accessibility.AccessibilityNodeInfo?) {
        if (!verifiedBrowserPackage(pkg) || !KeyboardSwitch.pausedIn(pkg)) return
        val reload = clicked != null && !inWebContent(clicked) && (
            clicked.viewIdResourceName.orEmpty().substringAfter(":id/") in
                setOf("reload_menu_id", "refresh_menu_id", "reload_button", "refresh_button") ||
                listOf(clicked.text, clicked.contentDescription).any {
                    it?.toString()?.trim()?.lowercase(java.util.Locale.ROOT) in
                        setOf("reload", "refresh", "reload page", "refresh page", "إعادة التحميل", "تحديث الصفحة")
                })
        KeyboardSwitch.onBrowserPage(pkg, browserPage(pkg), reload)
    }

    private fun inWebContent(node: android.view.accessibility.AccessibilityNodeInfo, toolbar: Int = 40): Boolean {
        if (isWebContent(node)) return true
        var parent = node.parent
        repeat(toolbar) {
            val current = parent ?: return false
            try {
                if (isWebContent(current)) return true
                parent = current.parent
            } finally { current.recycle() }
        }
        // Deeper than any toolbar, so this is a page.
        return (parent != null).also { parent?.recycle() }
    }

    private val loginWords = Regex("""\b(email|mail|user|username|login|sign in|password|pass|otp|code|phone|mobile)\b""")
    private val otherCode = Regex("""\b(postal|post|zip|country|area|city|state|promo|promotion|promotional|coupon|discount|gift|voucher|""" +
        """referral|invite|invitation|product|item|currency|language|color|colour|source|bar|qr)\s+codes?\b|رمز\s+(ال)?(بريد|منطقة|دولة|خصم)ي?ة?""")

    // Whole words keep app names such as Codex from matching the OTP word "code".
    internal fun loginLabel(context: String): Boolean {
        // The name of a field, such as user_name or sign-in, has words too.
        val words = context.replace('_', ' ').replace('-', ' ').replace(otherCode, " ")
        return loginWords.containsMatchIn(words) ||
            listOf("بريد", "مستخدم", "دخول", "كلمة المرور", "رمز").any { words.contains(it) }
    }

    internal fun browserAddress(node: android.view.accessibility.AccessibilityNodeInfo): Boolean {
        val id = node.viewIdResourceName.orEmpty().substringAfter(":id/").lowercase(java.util.Locale.ROOT)
        val hint = node.hintText?.toString()?.trim()?.lowercase(java.util.Locale.ROOT).orEmpty()
        return id in setOf("url_bar", "location_bar", "location_bar_edit_text", "location_bar_text", "omnibox", "address_bar") ||
            browsers[node.packageName?.toString()]?.addressBars?.any { it.equals(id, ignoreCase = true) } == true ||
            hint in setOf("url", "address", "search or url", "search or enter url", "رابط", "عنوان") ||
            node.inputType and InputType.TYPE_MASK_CLASS == InputType.TYPE_CLASS_TEXT &&
            node.inputType and InputType.TYPE_MASK_VARIATION == InputType.TYPE_TEXT_VARIATION_URI
    }

    internal fun loginField(node: android.view.accessibility.AccessibilityNodeInfo, hasPassword: Boolean): Boolean {
        if (!inputNode(node)) return false
        val variation = node.inputType and InputType.TYPE_MASK_VARIATION
        val kind = node.inputType and InputType.TYPE_MASK_CLASS
        if (browserAddress(node)) return false
        if (password(node)) return true
        val direct = labels(node)
        val context = direct + " " + nearbyLabels(node)
        val excluded = listOf("search", "query", "message", "comment", "chat", "بحث", "رسالة", "تعليق", "دردشة")
        if (node.isMultiLine || excluded.any { context.contains(it) } ||
            kind == InputType.TYPE_CLASS_TEXT && variation in listOf(InputType.TYPE_TEXT_VARIATION_URI,
                InputType.TYPE_TEXT_VARIATION_FILTER, InputType.TYPE_TEXT_VARIATION_SHORT_MESSAGE)) return false
        val named = loginLabel(context)
        val typed = kind == InputType.TYPE_CLASS_PHONE || kind == InputType.TYPE_CLASS_TEXT && variation in listOf(
            InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS)
        val pkg = node.packageName?.toString().orEmpty()
        if (samsung(pkg) && verifiedBrowserPackage(pkg) && inWebContent(node)) return named || typed || hasPassword || node.isEditable
        return named || typed || hasPassword && (kind == InputType.TYPE_CLASS_TEXT || node.isEditable)
    }

    private var lastSamsungToast = 0L
    private val diagnosticUntil = android.os.SystemClock.elapsedRealtime() + 15 * 60 * 1000

    private fun inspectSamsung(pkg: String, source: android.view.accessibility.AccessibilityNodeInfo?, diagnose: Boolean) {
        val roots = windowsOf(pkg).all
        var focused: android.view.accessibility.AccessibilityNodeInfo? = null
        try {
            for (root in roots) {
                val candidate = root.findFocus(android.view.accessibility.AccessibilityNodeInfo.FOCUS_INPUT)
                if (candidate != null) {
                    if (inputNode(candidate)) { focused = candidate; break }
                    candidate.recycle()
                }
            }
            val node = focused ?: source
            val hint = node?.let { labels(it) }.orEmpty()
            val address = node != null && browserAddress(node)
            val editable = node?.let { inputNode(it) } == true
            val page = node != null && inWebContent(node)
            val excluded = listOf("search", "query", "message", "comment", "chat", "بحث", "رسالة", "تعليق").any { hint.contains(it) }
            val allowed = !address && !excluded && node != null && (editable || page && node.className?.toString()?.contains("WebView", true) == true)
            val reason = when {
                !KeyboardSwitch.automaticEnabled(this) -> "disabled"
                !KeyboardSwitch.granted(this) -> "WRITE_SECURE_SETTINGS missing"
                node == null -> "no input node"
                address -> "address bar"
                excluded -> "search/message"
                !allowed -> "not editable/page input"
                else -> "accepted"
            }
            if (reason == "accepted") { cancelRestore(); KeyboardSwitch.activate(this, pkg) } else scheduleRestore()
            val now = android.os.SystemClock.elapsedRealtime()
            if (diagnose && now < diagnosticUntil && now - lastSamsungToast > 1500) {
                lastSamsungToast = now
                android.widget.Toast.makeText(this, "Samsung: domain=${browserHost(pkg) ?: "none"}; editable=$editable; $reason", android.widget.Toast.LENGTH_SHORT).show()
            }
        } finally { focused?.recycle(); roots.forEach { it.recycle() } }
    }

    private fun inspectFocus(source: android.view.accessibility.AccessibilityNodeInfo?) {
        if (!KeyboardSwitch.automaticEnabled(this)) { cancelRestore(); KeyboardSwitch.restore(this); return }
        val pkg = source?.packageName?.toString() ?: rootInActiveWindow?.let { try { it.packageName?.toString() } finally { it.recycle() } }
        if (samsung(pkg)) { inspectSamsung(pkg!!, source, false); return }
        val root = rootInActiveWindow ?: run { scheduleRestore(); return }
        try {
            // Ignore our own IME/dialog windows, and the autofill list of Android, while the underlying login field retains focus.
            // To switch the keyboard now would also end this one, with the account that the owner picked in it.
            if (root.packageName?.toString() in setOf(packageName, "android")) return
            val focused = root.findFocus(android.view.accessibility.AccessibilityNodeInfo.FOCUS_INPUT)
            val samsungWindow = samsung(root.packageName?.toString())
            val sourceFocus = if (samsungWindow && (focused == null || !inputNode(focused)))
                source?.findFocus(android.view.accessibility.AccessibilityNodeInfo.FOCUS_INPUT) else null
            val node = if (samsungWindow) {
                focused?.takeIf { inputNode(it) } ?: sourceFocus?.takeIf { inputNode(it) }
                    ?: source?.takeIf { inputNode(it) && inWebContent(it) }
            } else focused ?: source?.takeIf { inputNode(it) && it.isFocused }
            try {
                var visited = 0
                fun hasPassword(current: android.view.accessibility.AccessibilityNodeInfo, depth: Int): Boolean {
                    if (++visited > 500 || depth > 40) return false
                    if (current.isVisibleToUser && password(current)) return true
                    for (i in 0 until current.childCount) {
                        val child = current.getChild(i) ?: continue
                        try { if (hasPassword(child, depth + 1)) return true } finally { child.recycle() }
                    }
                    return false
                }
                if (node != null && loginField(node, hasPassword(root, 0))) {
                    cancelRestore()
                    pkg?.let { KeyboardSwitch.activate(this, it) }
                } else scheduleRestore()
            } finally { sourceFocus?.recycle(); focused?.recycle() }
        } finally { root.recycle() }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || event.packageName?.toString() == packageName) return
        if (!KeyboardSwitch.automaticEnabled(this) || NativeVault.activeProfile(this) == null) {
            detectionHandler.removeCallbacks(detectFocused)
            detectionPending = false
            cancelRestore()
            KeyboardSwitch.restore(this)
            return
        }
        eventPackage = event.packageName?.toString()
        if (eventPackage in browsers) changedBrowser = eventPackage
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            val root = rootInActiveWindow ?: return
            try {
                val window = root.window ?: return
                try {
                    val pkg = root.packageName?.toString()
                    if (window.type == android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION &&
                        pkg != null && pkg == eventPackage && pkg != packageName && pkg != "android") {
                        KeyboardSwitch.onForegroundApp(pkg)
                    }
                } finally { window.recycle() }
            } finally { root.recycle() }
            return
        }
        if (samsung(event.packageName?.toString()) && event.eventType in listOf(AccessibilityEvent.TYPE_VIEW_CLICKED, AccessibilityEvent.TYPE_VIEW_FOCUSED)) {
            val source = event.source
            try {
                val pkg = event.packageName.toString()
                updateManualOverride(pkg, source.takeIf { event.eventType == AccessibilityEvent.TYPE_VIEW_CLICKED })
                noticePage(pkg)
                inspectSamsung(pkg, source, true)
            } finally { source?.recycle() }
            return
        }
        when (event.eventType) {
            AccessibilityEvent.TYPE_VIEW_FOCUSED, AccessibilityEvent.TYPE_VIEW_CLICKED -> {
                detectionHandler.removeCallbacks(detectFocused)
                detectionPending = false
                val source = event.source
                try {
                    eventPackage?.let { updateManualOverride(it, source.takeIf { event.eventType == AccessibilityEvent.TYPE_VIEW_CLICKED }) }
                    eventPackage?.let(::noticePage)
                    inspectFocus(source)
                } finally { source?.recycle() }
            }
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> if (!detectionPending) {
                detectionPending = true
                detectionHandler.postDelayed(detectFocused, 100)
            }
        }
    }
    override fun onInterrupt() { detectionHandler.removeCallbacksAndMessages(null); detectionPending = false; cancelRestore(); KeyboardSwitch.restore(this) }
    override fun onDestroy() {
        detectionHandler.removeCallbacksAndMessages(null)
        keyboardPreferences.unregisterOnSharedPreferenceChangeListener(settingsListener)
        active = null
        onPageChanged?.invoke()
        KeyboardSwitch.restore(this)
        super.onDestroy()
    }
}
