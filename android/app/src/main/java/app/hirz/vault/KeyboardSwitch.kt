package app.hirz.vault

import android.accessibilityservice.AccessibilityService
import android.content.*
import android.content.pm.PackageManager
import android.provider.Settings
import android.text.InputType
import android.view.accessibility.AccessibilityEvent
import android.view.inputmethod.InputMethodManager

internal fun httpsAddressHost(text: String?): String? = compatibilityHost(text ?: "")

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
class LoginFocusService : AccessibilityService() {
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
        var onSamsungPageChanged: (() -> Unit)? = null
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

    private fun verifiedBrowserPackage(pkg: String?): Boolean =
        pkg != null && isVerifiedBrowser(pkg, runCatching { signer(pkg) }.getOrNull())

    fun fillBoth(
        pkg: String,
        username: String,
        secret: String,
        expectedHost: String? = null,
        complete: () -> Unit,
    ): Boolean {
        val verifiedBrowser = verifiedBrowserPackage(pkg)
        val initialHost = expectedHost ?: if (verifiedBrowser) browserHost(pkg) else null
        if (verifiedBrowser && initialHost == null) return false
        val root = rootInActiveWindow ?: return false
        if (root.packageName?.toString() != pkg) { root.recycle(); return false }
        val entries = fields(root)
        val pass = entries.firstOrNull { password(it) }
        val user = pass?.let { entries.take(entries.indexOf(it)).lastOrNull { node -> !password(node) } }
        if (user == null || pass == null || !pass.isVisibleToUser || !pass.isEditable || !password(pass)) {
            entries.forEach { it.recycle() }
            return false
        }
        fun write(node: android.view.accessibility.AccessibilityNodeInfo, value: String) =
            node.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,
                android.os.Bundle().apply { putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value) })
        if (!write(user, username)) { entries.forEach { it.recycle() }; return false }
        android.os.Handler(mainLooper).postDelayed({
            try {
                val current = rootInActiveWindow
                val samePackage = current?.packageName?.toString() == pkg
                current?.recycle()
                val refreshed = pass.refresh()
                val currentHost = if (verifiedBrowser || initialHost != null) browserHost(pkg) else null
                val validAfterDelay = isFillBothPostDelayValid(
                    sameWindowPackage = samePackage,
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
        val roots = if (samsung(pkg)) samsungRoots(pkg) else listOfNotNull(rootInActiveWindow)
        try {
            for (root in roots) {
                if (root.packageName?.toString() != pkg) continue
                val field = root.findFocus(android.view.accessibility.AccessibilityNodeInfo.FOCUS_INPUT) ?: continue
                try {
                    if (!field.isFocused || !field.isVisibleToUser || !field.isEditable || field.packageName?.toString() != pkg) continue
                    action(field)?.let { return it }
                } finally { field.recycle() }
            }
            return null
        } finally { roots.forEach { it.recycle() } }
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
    private val restoreKeyboard = Runnable {
        restorePending = false
        KeyboardSwitch.restore(this)
    }
    private val detectFocused = Runnable {
        detectionPending = false
        val pkg = eventPackage
        if (pkg != null) updateManualOverride(pkg, null)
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

    fun browserPage(pkg: String): String? {
        if (!verifiedBrowserPackage(pkg)) return null
        val ids = when {
            samsung(pkg) -> listOf("location_bar_edit_text", "url_bar", "location_bar_text", "location_bar")
            pkg.startsWith("org.mozilla.") -> listOf("mozac_browser_toolbar_url_view", "mozac_browser_toolbar_edit_url_view")
            pkg in browsers -> listOf("url_bar")
            else -> return null
        }
        val root = rootInActiveWindow ?: return null
        try {
            if (root.packageName?.toString() != pkg) return null
            for (id in ids) {
                val nodes = root.findAccessibilityNodeInfosByViewId("$pkg:id/$id")
                try {
                    for (node in nodes) {
                        if (!node.isVisibleToUser || node.isFocused || inWebContent(node)) continue
                        normalizeHttpsPage(node.text?.toString())?.let { return it }
                    }
                } finally { nodes.forEach { it.recycle() } }
            }
            return null
        } finally { root.recycle() }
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

    private fun inWebContent(node: android.view.accessibility.AccessibilityNodeInfo): Boolean {
        if (node.className?.toString()?.contains("WebView", true) == true) return true
        var parent = node.parent
        repeat(40) {
            val current = parent ?: return false
            try {
                if (current.className?.toString()?.contains("WebView", true) == true) return true
                parent = current.parent
            } finally { current.recycle() }
        }
        parent?.recycle()
        return false
    }

    private fun addressHost(text: String?): String? = httpsAddressHost(text)

    // Whole words keep app names such as Codex from matching the OTP word "code".
    internal fun loginLabel(context: String): Boolean {
        val english = Regex("""\b(email|mail|user|username|login|sign in|password|pass|otp|code|phone|mobile)\b""")
        return english.containsMatchIn(context) ||
            listOf("بريد", "مستخدم", "دخول", "كلمة المرور", "رمز").any { context.contains(it) }
    }

    internal fun browserAddress(node: android.view.accessibility.AccessibilityNodeInfo): Boolean {
        val id = node.viewIdResourceName.orEmpty().substringAfter(":id/").lowercase(java.util.Locale.ROOT)
        val hint = node.hintText?.toString()?.trim()?.lowercase(java.util.Locale.ROOT).orEmpty()
        return id in setOf("url_bar", "location_bar", "location_bar_edit_text", "location_bar_text", "omnibox", "address_bar") ||
            hint in setOf("url", "address", "search or url", "search or enter url", "رابط", "عنوان") ||
            node.inputType and InputType.TYPE_MASK_CLASS == InputType.TYPE_CLASS_TEXT &&
            node.inputType and InputType.TYPE_MASK_VARIATION == InputType.TYPE_TEXT_VARIATION_URI
    }

    private fun loginField(node: android.view.accessibility.AccessibilityNodeInfo, hasPassword: Boolean): Boolean {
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
        val verifiedBrowser = verifiedBrowserPackage(pkg)
        if (verifiedBrowser && samsung(pkg) && inWebContent(node)) return named || typed || hasPassword || node.isEditable
        if (verifiedBrowser) return named
        return named || typed || hasPassword && (kind == InputType.TYPE_CLASS_TEXT || node.isEditable)
    }

    fun browserHost(pkg: String): String? {
        if (!verifiedBrowserPackage(pkg)) return null
        if (samsung(pkg)) return samsungHost(pkg)
        val addressIds = when {
            pkg.startsWith("org.mozilla.") -> listOf("mozac_browser_toolbar_url_view", "mozac_browser_toolbar_edit_url_view")
            samsung(pkg) -> listOf("location_bar_edit_text", "location_bar_text", "url_bar", "location_bar")
            pkg in browsers -> listOf("url_bar")
            else -> return null
        }
        val root = rootInActiveWindow ?: return null
        try {
            if (root.packageName?.toString() != pkg) return null
            for (id in addressIds) {
                val nodes = root.findAccessibilityNodeInfosByViewId("$pkg:id/$id")
                try {
                    for (node in nodes) {
                        if (!node.isVisibleToUser || node.isFocused) continue
                        if (samsung(pkg) && inWebContent(node)) continue
                        httpsAddressHost(node.text?.toString())?.let { return it }
                    }
                } finally { nodes.forEach { it.recycle() } }
            }
            if (samsung(pkg)) {
                val bounds = android.graphics.Rect()
                root.getBoundsInScreen(bounds)
                val toolbarBottom = bounds.top + (160 * resources.displayMetrics.density).toInt()
                var visited = 0
                fun scan(node: android.view.accessibility.AccessibilityNodeInfo, depth: Int): String? {
                    if (++visited > 400 || depth > 35 || !node.isVisibleToUser ||
                        node.className?.toString()?.contains("WebView", true) == true) return null
                    val area = android.graphics.Rect()
                    node.getBoundsInScreen(area)
                    if (!node.isFocused && area.top >= bounds.top && area.bottom <= toolbarBottom && area.height() > 0) {
                        httpsAddressHost(node.text?.toString())?.let { return it }
                        httpsAddressHost(node.contentDescription?.toString())?.let { return it }
                    }
                    for (i in 0 until node.childCount) {
                        val child = node.getChild(i) ?: continue
                        try { scan(child, depth + 1)?.let { return it } } finally { child.recycle() }
                    }
                    return null
                }
                return scan(root, 0)
            }
            return null
        } finally { root.recycle() }
    }

    private var lastSamsungHost: String? = null
    private var lastSamsungToast = 0L
    private val diagnosticUntil = android.os.SystemClock.elapsedRealtime() + 15 * 60 * 1000

    private fun samsungRoots(pkg: String): List<android.view.accessibility.AccessibilityNodeInfo> {
        val roots = mutableListOf<android.view.accessibility.AccessibilityNodeInfo>()
        rootInActiveWindow?.let { if (it.packageName?.toString() == pkg) roots.add(it) else it.recycle() }
        for (window in windows) {
            try {
                window.root?.let { if (it.packageName?.toString() == pkg) roots.add(it) else it.recycle() }
            } finally { window.recycle() }
        }
        return roots
    }

    private fun samsungHost(pkg: String): String? {
        if (!verifiedBrowserPackage(pkg)) return null
        val roots = samsungRoots(pkg)
        try {
            // Prefer actual browser chrome; never select a link from website content.
            for (root in roots) for (id in listOf("location_bar_edit_text", "url_bar", "location_bar", "location_bar_text")) {
                val nodes = root.findAccessibilityNodeInfosByViewId("$pkg:id/$id")
                try {
                    for (node in nodes) if (!node.isFocused && node.isVisibleToUser && !inWebContent(node)) {
                        httpsAddressHost(node.text?.toString())?.let { return it }
                        httpsAddressHost(node.contentDescription?.toString())?.let { return it }
                    }
                } finally { nodes.forEach { it.recycle() } }
            }
            for (root in roots) {
                var count = 0
                fun scan(node: android.view.accessibility.AccessibilityNodeInfo, depth: Int): String? {
                    if (++count > 600 || depth > 40 || !node.isVisibleToUser ||
                        node.className?.toString()?.contains("WebView", true) == true) return null
                    if (!node.isFocused && !node.isPassword) {
                        httpsAddressHost(node.text?.toString())?.let { return it }
                        httpsAddressHost(node.contentDescription?.toString())?.let { return it }
                    }
                    for (i in 0 until node.childCount) {
                        val child = node.getChild(i) ?: continue
                        try { scan(child, depth + 1)?.let { return it } } finally { child.recycle() }
                    }
                    return null
                }
                scan(root, 0)?.let { return it }
            }
            return null
        } finally { roots.forEach { it.recycle() } }
    }

    private fun inspectSamsung(pkg: String, source: android.view.accessibility.AccessibilityNodeInfo?, diagnose: Boolean) {
        val host = samsungHost(pkg)
        if (host != lastSamsungHost) {
            lastSamsungHost = host
            onSamsungPageChanged?.invoke()
        }
        val roots = samsungRoots(pkg)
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
                android.widget.Toast.makeText(this, "Samsung: domain=${host ?: "none"}; editable=$editable; $reason", android.widget.Toast.LENGTH_SHORT).show()
            }
        } finally { focused?.recycle(); roots.forEach { it.recycle() } }
    }

    private fun inspectFocus(source: android.view.accessibility.AccessibilityNodeInfo?) {
        if (!KeyboardSwitch.automaticEnabled(this)) { cancelRestore(); KeyboardSwitch.restore(this); return }
        val pkg = source?.packageName?.toString() ?: rootInActiveWindow?.let { try { it.packageName?.toString() } finally { it.recycle() } }
        if (samsung(pkg)) { inspectSamsung(pkg!!, source, false); return }
        val root = rootInActiveWindow ?: run { scheduleRestore(); return }
        try {
            // Ignore our own IME/dialog windows while the underlying login field retains focus.
            if (root.packageName?.toString() == packageName) return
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
        KeyboardSwitch.restore(this)
        super.onDestroy()
    }
}
