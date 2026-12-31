package app.hirz.vault

import android.accessibilityservice.AccessibilityService
import android.os.Bundle
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import org.robolectric.shadows.ShadowAccessibilityNodeInfo
import org.robolectric.shadows.ShadowAccessibilityWindowInfo
import java.io.File
import java.util.concurrent.TimeUnit

/** Robolectric cannot search by the name of a view. Like Android, this finds views only, never a part of a page. */
@Implements(AccessibilityNodeInfo::class)
class SearchableNode : ShadowAccessibilityNodeInfo() {
    @RealObject private lateinit var self: AccessibilityNodeInfo

    @Implementation
    fun findAccessibilityNodeInfosByViewId(id: String): List<AccessibilityNodeInfo> = buildList {
        fun search(node: AccessibilityNodeInfo) {
            if (node.viewIdResourceName == id) add(node)
            if (node.className?.contains("WebView") != true) for (i in 0 until node.childCount) search(node.getChild(i))
        }
        search(self)
    }

    @Implementation
    fun findFocus(focus: Int): AccessibilityNodeInfo? {
        fun search(node: AccessibilityNodeInfo): AccessibilityNodeInfo? =
            if (node.isFocused) node else (0 until node.childCount).firstNotNullOfOrNull { node.getChild(it)?.let(::search) }
        return search(self)
    }

    @Implementation
    public override fun performAction(action: Int, arguments: Bundle?): Boolean {
        val text = arguments?.getCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE)
        if (action == AccessibilityNodeInfo.ACTION_SET_TEXT) written += "${self.viewIdResourceName.substringAfter("/")}=$text"
        return true
    }

    /** Android names a child that it then cannot read. */
    @Implementation
    public override fun getChildCount(): Int = if (self.viewIdResourceName == "unreadable") 1 else super.getChildCount()

    @Implementation
    public override fun getChild(index: Int): AccessibilityNodeInfo? =
        if (self.viewIdResourceName == "unreadable") null else super.getChild(index)

    /** A copy of a node loses its window here, so the tests keep the window in the name of its root. */
    @Implementation
    public override fun getWindowId() = self.viewIdResourceName?.substringAfter("window:", "")?.toIntOrNull() ?: -1

    companion object {
        /** What was written into the fields of all windows. */
        val written = mutableListOf<String>()
    }
}

/** Android gives new windows at every call. Robolectric gives the same ones again, so they must stay usable. */
@Implements(AccessibilityWindowInfo::class)
class KeptWindow : ShadowAccessibilityWindowInfo() {
    @Implementation public override fun recycle() = Unit
}

/** Takes every browser of the list for a real one: a test cannot sign like it. */
class TestedDetection : LoginFocusService() {
    override fun verifiedBrowserPackage(pkg: String?) = pkg in browsers
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], shadows = [SearchableNode::class, KeptWindow::class])
class BrowsersTest {
    private val res = File(System.getProperty("hirz.repo"), "android/app/src/main/res")
    private val chrome = "com.android.chrome"
    private val samsung = "com.sec.android.app.sbrowser"
    private val firefox = "org.mozilla.firefox"
    private val service by lazy { Robolectric.buildService(TestedDetection::class.java).get() }

    @After fun forget() { LoginFocusService.onPageChanged = null; SearchableNode.written.clear() }

    private fun node(pkg: String, id: String? = null, text: String? = null, description: String? = null, type: String = "android.view.View",
        vararg children: AccessibilityNodeInfo): AccessibilityNodeInfo = AccessibilityNodeInfo.obtain().apply {
        packageName = pkg
        viewIdResourceName = id
        this.text = text
        contentDescription = description
        className = type
        isVisibleToUser = true
        children.forEach { shadowOf(this).addChild(it) }
    }

    private fun bar(pkg: String, id: String, text: String?, description: String? = null) =
        node(pkg, children = arrayOf(node(pkg, "$pkg:id/$id", text, description)))

    private fun firefoxBar(description: String, vararg beside: AccessibilityNodeInfo) =
        node(firefox, children = arrayOf(*beside, node(firefox, "ADDRESSBAR_URL_BOX", description = description)))

    private fun show(vararg roots: AccessibilityNodeInfo, active: AccessibilityNodeInfo? = roots.firstOrNull(), focused: AccessibilityNodeInfo? = active) {
        val windows = roots.mapIndexed { at, root ->
            AccessibilityWindowInfo.obtain().also {
                shadowOf(it).apply { setId(at + 1); setActive(root === active); setFocused(root === focused) }
                root.viewIdResourceName = "window:$at" // See SearchableNode.
                shadowOf(it).setRoot(root)
            }
        }
        shadowOf(service as AccessibilityService).setWindows(windows)
        shadowOf(service as AccessibilityService).setRootInActiveWindow(active)
    }

    private fun host(pkg: String, vararg roots: AccessibilityNodeInfo): String? { show(*roots); return service.browserHost(pkg) }

    @Test fun everySignatureIsOneOfGooglesList() {
        val apps = JSONObject(File(res, "raw/privileged_apps.json").readText()).getJSONArray("apps")
        val official = (0 until apps.length()).map { apps.getJSONObject(it).getJSONObject("info") }.associate { info ->
            val keys = info.getJSONArray("signatures")
            info.getString("package_name") to (0 until keys.length()).map { keys.getJSONObject(it) }
                .filter { it.getString("build") == "release" }.map { it.getString("cert_fingerprint_sha256").replace(":", "") }.toSet()
        }
        for ((pkg, browser) in browsers) assertEquals(pkg, official[pkg], browser.signatures)
    }

    @Test fun chromeBetaIsVerified() {
        assertTrue(isVerifiedBrowser("com.chrome.beta", "DA633D34B69E63AE2103B49D53CE052FC5F7F3C53AAB94FDC2A208BDFD14249C"))
        assertFalse(isVerifiedBrowser("com.chrome.beta", "DA633D34B69E63AE2103B49D53CE052FC5F7F3C53AB94FDC2A208BDFD14249C"))
        assertFalse(isVerifiedBrowser("com.chrome.beta", null))
        assertFalse(isVerifiedBrowser(null, null))
    }

    @Test fun autofillAsksForTheSameBrowsers() {
        val config = File(res, "xml/autofill_service_config.xml").readText()
        val packages = Regex("""<compatibility-package android:name="([^"]+)"""").findAll(config).map { it.groupValues[1] }.toList()
        assertEquals(browsers.keys.sorted(), packages.sorted())
    }

    @Test fun anAddressIsTakenWholeOrNotAtAll() {
        assertEquals("example.com/login", addressIn("  example.com/login\u00A0"))
        assertEquals("example.com", addressIn("\u200Eexample.com\u200F "))
        assertEquals("https://example.com", addressIn("https://example.com"))
        for (nothing in listOf(null, "", " ", "Search or type web address", "javascript:alert(1)")) assertNull(nothing, addressIn(nothing))
        for (refused in listOf("example.com. Not secure", "example.com. Your connection to this site is not secure", "example.com الموقع غير آمن",
            "http://example.com", "HTTP://example.com", "amazon.com deals")) assertEquals(refused, "", addressIn(refused))
    }

    @Test fun firefoxTextWithATitleIsRefused() {
        assertEquals("example.com/login", taggedAddressIn(" example.com/login. Search or enter address"))
        assertNull(taggedAddressIn("Search or enter address"))
        assertNull(taggedAddressIn("amazon.com. Sign in evil.example. Search or enter address"))
        assertNull(taggedAddressIn("amazon.com evil.example. Search or enter address"))
        assertNull(taggedAddressIn(" Cached page | example.com. Search or enter address"))
    }

    @Test fun everyKindOfAddressBarIsRead() {
        for ((pkg, id) in listOf(chrome to "url_bar", "com.microsoft.emmx.beta" to "url_bar", "com.vivaldi.browser" to "url_bar",
            "com.opera.browser" to "url_field", "com.opera.mini.native" to "url_field", "com.duckduckgo.mobile.android" to "omnibarTextInput",
            samsung to "location_bar_edit_text", firefox to "mozac_browser_toolbar_url_view", "org.mozilla.focus" to "display_url"))
            assertEquals(pkg, "example.com", host(pkg, bar(pkg, id, "example.com/login")))
        assertEquals("example.com", host(firefox, firefoxBar(" example.com/login. Search or enter address")))
    }

    @Test fun theDescriptionCountsWhenThereIsNoText() {
        assertEquals("example.com", host(chrome, bar(chrome, "url_bar", null, "example.com")))
        assertNull(host(chrome, bar(chrome, "url_bar", "example.com. Not secure", "example.com")))
        assertNull(host(samsung, node(samsung, children = arrayOf(
            node(samsung, "$samsung:id/location_bar_edit_text", "http://example.com"), node(samsung, "$samsung:id/location_bar_text", "example.com")))))
    }

    @Test fun theKeyboardOrAWindowOnTopDoesNotHideTheBrowser() {
        fun withKeyboard() {
            val keyboard = node("app.hirz.vault")
            val page = bar(chrome, "url_bar", "example.com")
            show(keyboard, page, active = keyboard, focused = page)
        }
        withKeyboard()
        assertEquals("example.com", service.browserHost(chrome))
        withKeyboard()
        assertEquals("example.com/", service.browserPage(chrome))
    }

    @Test fun twoWindowsMustShowTheSameWebsite() {
        assertEquals("example.com", host(chrome, bar(chrome, "url_bar", "example.com/a"), bar(chrome, "url_bar", "example.com/b")))
        assertNull(host(chrome, bar(chrome, "url_bar", "example.com"), bar(chrome, "url_bar", "other.example")))
        assertNull(host(chrome, bar(chrome, "url_bar", "example.com"), bar(chrome, "url_bar", "http://example.com")))
    }

    /** A page can hide its address (fullscreen), or have one that cannot be read. Another window must not answer for it. */
    @Test fun anotherWindowNeverAnswersForTheOneInUse() {
        val hidden = { node(chrome, children = arrayOf(node(chrome, "$chrome:id/url_bar", "evil.example").apply { isVisibleToUser = false })) }
        for (evil in listOf(hidden, { node(chrome) }, { bar(chrome, "url_bar", "b\u00FCcher.example") }, { bar(chrome, "url_bar", "evil.example/{x}") }))
            assertNull(host(chrome, evil(), bar(chrome, "url_bar", "bank.example")))
        // Without an address, a window that is not in use changes nothing.
        assertEquals("bank.example", host(chrome, bar(chrome, "url_bar", "bank.example"), hidden()))
    }

    @Test fun nobodyKnowsTheWebsiteWhenTheActiveWindowIsNotTheOneWithTheFocus() {
        val bank = bar(chrome, "url_bar", "bank.example")
        val other = node(chrome)
        show(bank, other, active = other, focused = bank)
        assertNull(service.browserHost(chrome))
    }

    @Test fun everyScreenCounts() {
        fun onTwoScreens(phone: AccessibilityNodeInfo, monitor: AccessibilityNodeInfo) {
            show(phone, monitor, active = monitor, focused = monitor)
            val windows = service.windows
            shadowOf(service as AccessibilityService).setWindowsOnDisplay(0, windows.take(1))
            shadowOf(service as AccessibilityService).setWindowsOnDisplay(2, windows.drop(1))
        }
        onTwoScreens(node("app.example"), bar(chrome, "url_bar", "example.com"))
        assertEquals("example.com", service.browserHost(chrome))
        onTwoScreens(bar(chrome, "url_bar", "bank.example"), node(chrome))
        assertNull(service.browserHost(chrome))
        onTwoScreens(bar(chrome, "url_bar", "bank.example"), bar(chrome, "url_bar", "evil.example"))
        assertNull(service.browserHost(chrome))
    }

    @Test fun aWindowInUseThatDoesNotAnswerIsNotReplaced() {
        val screens = shadowOf(service as AccessibilityService)
        show(bar(chrome, "url_bar", "bank.example"))
        val silent = AccessibilityWindowInfo.obtain().also { shadowOf(it).apply { setId(9); setFocused(true) } }
        screens.setWindows(service.windows + silent)
        screens.setRootInActiveWindow(null)
        assertNull(service.browserHost(chrome))
        assertFalse(fill("bank.example"))
    }

    @Test fun eachScreenCanHaveItsOwnFocus() {
        val phone = bar(chrome, "url_bar", "bank.example")
        val monitor = node(chrome)
        show(phone, monitor, active = monitor, focused = monitor)
        service.windows.forEach { shadowOf(it).setFocused(true) }
        assertNull(service.browserHost(chrome))
    }

    @Test fun theActiveWindowDecidesWhenNoneHasTheFocus() {
        show(bar(chrome, "url_bar", "example.com"), focused = null)
        assertEquals("example.com", service.browserHost(chrome))
    }

    /** The autofill list of Android belongs to the system and takes the focus, while the owner still types in the browser. */
    @Test fun aListOverTheOnlyWindowDoesNotHideTheWebsite() {
        val list = { node("android") }
        list().let { show(bar(chrome, "url_bar", "github.com"), it, active = it, focused = it) }
        assertEquals("github.com", service.browserHost(chrome))
        // With two windows, nobody knows under which one the owner types.
        for (other in listOf(bar(chrome, "url_bar", "evil.example"), node(chrome))) {
            list().let { show(bar(chrome, "url_bar", "github.com"), other, it, active = it, focused = it) }
            assertNull(service.browserHost(chrome))
        }
        // The website is that of the page, also here.
        list().let { show(node(chrome), it, active = it, focused = it) }
        assertNull(service.browserHost(chrome))
    }

    /** GitHub above, another website below, both in Chrome. */
    @Test fun anAccountPickedInOneWindowDoesNotReachTheOther() {
        fun split(typeBelow: Boolean): BrowserPage {
            val above = bar(chrome, "url_bar", "github.com/login")
            val below = bar(chrome, "url_bar", "auth.wikimedia.org")
            show(above, below, active = if (typeBelow) below else above)
            return service.readPage(chrome)
        }
        val above = split(typeBelow = false)
        assertEquals(BrowserPage(null, "github.com", 0), above)
        val choice = AccountChoice().apply { make("github2", "me", chrome, above, 0) }
        assertTrue(choice.countsOn(chrome, split(typeBelow = false), 1))
        var heard = 0
        LoginFocusService.onPageChanged = { heard++ }
        val below = split(typeBelow = true)
        assertEquals(BrowserPage(null, "auth.wikimedia.org", 1), below)
        assertFalse(choice.countsOn(chrome, below, 1))
        assertNull(choice.id)
        split(typeBelow = false)
        heard = 0
        val lower = bar(chrome, "url_bar", "auth.wikimedia.org")
        show(bar(chrome, "url_bar", "github.com"), lower, active = lower)
        service.noticePage(chrome)
        assertEquals(1, heard) // The website was unknown before and still is, but the window is another one.
    }

    /** To go back to the keyboard before this one ends it, and with it the picked account. */
    @Test fun theAutofillListDoesNotBringBackTheOtherKeyboard() {
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions("android.permission.WRITE_SECURE_SETTINGS")
        val setting = android.provider.Settings.Secure.DEFAULT_INPUT_METHOD
        val own = android.content.ComponentName(app, HirzKeyboardService::class.java).flattenToShortString()
        val before = KeyboardSwitch::class.java.getDeclaredField("previous").apply { isAccessible = true }
        val inspect = LoginFocusService::class.java.getDeclaredMethod("inspectFocus", AccessibilityNodeInfo::class.java).apply { isAccessible = true }
        fun keyboardUnder(top: AccessibilityNodeInfo): String? {
            android.provider.Settings.Secure.putString(app.contentResolver, setting, own)
            before.set(KeyboardSwitch, "com.other/.Keyboard")
            show(login("github", "github.com"), top, active = top)
            inspect.invoke(service, null)
            shadowOf(Looper.getMainLooper()).idleFor(1, TimeUnit.SECONDS)
            return android.provider.Settings.Secure.getString(app.contentResolver, setting)
        }
        try {
            assertEquals(own, keyboardUnder(node("android")))
            assertEquals("com.other/.Keyboard", keyboardUnder(node("com.example")))
        } finally { before.set(KeyboardSwitch, null) }
    }

    /** The detection and the switching are two settings. */
    @Test fun withoutAutomaticSwitchingTheWebsiteIsStillKnownAndNoKeyboardChanges() {
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions("android.permission.WRITE_SECURE_SETTINGS")
        newPhone()
        java.security.Security.addProvider(FakeKeys())
        NativeVault(app).replace("one", org.json.JSONArray(), org.json.JSONArray())
        val setting = android.provider.Settings.Secure.DEFAULT_INPUT_METHOD
        val own = android.content.ComponentName(app, HirzKeyboardService::class.java).flattenToShortString()
        val methods = shadowOf(app.getSystemService(android.view.inputmethod.InputMethodManager::class.java))
        methods.setEnabledInputMethodInfoList(listOf(android.view.inputmethod.InputMethodInfo(app.packageName, HirzKeyboardService::class.java.name, "", "")))
        fun keyboardAfterTheEvents(site: String): String? {
            android.provider.Settings.Secure.putString(app.contentResolver, setting, "com.other/.Keyboard")
            var heard = 0
            LoginFocusService.onPageChanged = { heard++ }
            show(login(site, "$site.com"))
            for (type in listOf(AccessibilityEvent.TYPE_VIEW_FOCUSED, AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED)) {
                service.onAccessibilityEvent(AccessibilityEvent.obtain(type).apply { packageName = chrome })
                shadowOf(Looper.getMainLooper()).idleFor(1, TimeUnit.SECONDS)
            }
            assertEquals("the keyboard hears of $site", 1, heard)
            assertEquals("$site.com", service.browserHost(chrome))
            return android.provider.Settings.Secure.getString(app.contentResolver, setting)
        }
        try {
            KeyboardSwitch.setAutomatic(app, false)
            assertEquals("com.other/.Keyboard", keyboardAfterTheEvents("github"))
            KeyboardSwitch.setAutomatic(app, true)
            assertEquals(own, keyboardAfterTheEvents("gitlab"))
            // Turned off while HirzPass had switched: the other keyboard comes back, and nothing changes the next one.
            KeyboardSwitch.setAutomatic(app, false)
            assertEquals("com.other/.Keyboard", android.provider.Settings.Secure.getString(app.contentResolver, setting))
            android.provider.Settings.Secure.putString(app.contentResolver, setting, own)
            service.onInterrupt()
            assertEquals(own, android.provider.Settings.Secure.getString(app.contentResolver, setting))
        } finally {
            KeyboardSwitch::class.java.getDeclaredField("previous").apply { isAccessible = true }.set(KeyboardSwitch, null)
            app.getSharedPreferences(NativeVault.PREFS_NAME, 0).edit().clear().commit()
            java.security.Security.removeProvider("AndroidKeyStore")
        }
    }

    @Test fun aWindowThatDoesNotAnswerCouldBeTheOneInUse() {
        val list = node("android")
        show(bar(chrome, "url_bar", "bank.example"), list, active = list, focused = list)
        val silent = AccessibilityWindowInfo.obtain().also { shadowOf(it).apply { setId(9); setType(AccessibilityWindowInfo.TYPE_APPLICATION) } }
        shadowOf(service as AccessibilityService).setWindows(service.windows + silent)
        assertNull(service.browserHost(chrome))
    }

    @Test fun bothFieldsAreFilledUnderAList() {
        val list = node("android")
        show(login("github", "github.com"), list, active = list, focused = list)
        assertTrue(fill("github.com"))
        assertEquals(listOf("user=me", "password=secret"), SearchableNode.written)
    }

    /** The keyboard read nothing while a window was on top. The same website is news for it then. */
    @Test fun theKeyboardHearsThatTheWebsiteIsBack() {
        var heard = 0
        LoginFocusService.onPageChanged = { heard++ }
        show(bar(chrome, "url_bar", "example.com")); service.noticePage(chrome)
        show(node(chrome)); assertNull(service.readPage(chrome).host)
        heard = 0
        show(bar(chrome, "url_bar", "example.com")); service.noticePage(chrome)
        assertEquals(1, heard)
    }

    private fun login(name: String, address: String?): AccessibilityNodeInfo {
        val user = node(chrome, "$name/user").apply { isEditable = true; isFocused = true }
        val password = node(chrome, "$name/password").apply { isEditable = true; isPassword = true }
        return node(chrome, children = arrayOf(node(chrome, "$chrome:id/url_bar", address), user, password))
    }

    private fun fill(host: String): Boolean {
        var done = false
        service.fillBoth(chrome, "me", "secret", host) { done = true }
        shadowOf(Looper.getMainLooper()).idleFor(1, TimeUnit.SECONDS)
        return done
    }

    @Test fun onlyTheWindowInUseIsFilled() {
        show(login("bank", "bank.example"), node(chrome))
        assertTrue(fill("bank.example"))
        assertEquals(listOf("user=me", "password=secret"), SearchableNode.written)
    }

    @Test fun nothingIsWrittenIntoAPageWithoutItsOwnAddress() {
        show(login("evil", null), bar(chrome, "url_bar", "bank.example"))
        assertFalse(fill("bank.example"))
        show(login("evil", "evil.example"))
        assertFalse(fill("bank.example"))
        assertEquals(emptyList<String>(), SearchableNode.written)
    }

    @Test fun aFieldOfAnotherWindowIsNeverFilled() {
        show(node(chrome), login("other", "bank.example"))
        assertFalse(service.fillFocused(chrome, "secret"))
        assertEquals(emptyList<String>(), SearchableNode.written)
        show(login("bank", "bank.example"))
        assertTrue(service.fillFocused(chrome, "me"))
        assertEquals(listOf("user=me"), SearchableNode.written)
    }

    @Test fun firefoxThatCannotBeReadWholeHasNoAddress() {
        val many = Array(600) { node(firefox) }
        assertNull(host(firefox, node(firefox, children = arrayOf(node(firefox, "ADDRESSBAR_URL_BOX", description = " example.com. Search"), *many))))
    }

    @Test fun anotherAppIsNeverRead() {
        assertNull(host(chrome, bar(samsung, "url_bar", "example.com")))
        assertNull(host("com.example.browser", bar("com.example.browser", "url_bar", "example.com")))
    }

    @Test fun aTabTitleIsNoAddress() {
        assertNull(host(samsung, node(samsung, children = arrayOf(node(samsung, "$samsung:id/tab_title", "amazon.com")))))
        assertEquals("evil.example", host(samsung, node(samsung, children = arrayOf(
            node(samsung, "$samsung:id/tab_title", "amazon.com"), node(samsung, "$samsung:id/location_bar_edit_text", "evil.example")))))
    }

    @Test fun aPageCannotPretendToBeTheAddressBar() {
        val fake = node(firefox, "ADDRESSBAR_URL_BOX", description = " amazon.com. Search or enter address")
        val page = node(firefox, type = "android.webkit.WebView", children = arrayOf(fake))
        assertNull(host(firefox, node(firefox, children = arrayOf(page))))
        assertEquals("evil.example", host(firefox, firefoxBar(" evil.example. Search or enter address", page)))
    }

    @Test fun firefoxOnAPageThatIsNotSecureHasNoAddress() {
        val warning = node(firefox, "browser.toolbar.site.info.insecure.connection", description = "Site information")
        assertNull(host(firefox, firefoxBar(" example.com. Search or enter address", warning)))
    }

    @Test fun anAddressThatIsBeingTypedOrIsHiddenDoesNotCount() {
        val typed = node(chrome, "$chrome:id/url_bar", "example.com").apply { isFocused = true }
        assertNull(host(chrome, node(chrome, children = arrayOf(typed))))
        val hidden = node(chrome, "$chrome:id/url_bar", "example.com").apply { isVisibleToUser = false }
        assertNull(host(chrome, node(chrome, children = arrayOf(hidden))))
    }

    private fun input(pkg: String, type: Int, hint: String = "") = node(pkg, "$pkg:id/field").apply {
        isEditable = true
        inputType = type
        hintText = hint
    }

    @Test fun typedFieldsAreLoginFieldsInEveryBrowser() {
        val email = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS
        val plain = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT
        for (pkg in listOf(chrome, firefox, "com.brave.browser")) {
            assertTrue(service.loginField(input(pkg, email), hasPassword = false))
            assertTrue(service.loginField(input(pkg, android.text.InputType.TYPE_CLASS_PHONE), hasPassword = false))
            assertTrue(service.loginField(input(pkg, plain, "Customer ID"), hasPassword = true))
            assertFalse(service.loginField(input(pkg, plain, "Customer ID"), hasPassword = false))
            assertFalse(service.loginField(input(pkg, plain, "Search"), hasPassword = true))
        }
    }

    @Test fun anAddressBarIsNoLoginField() {
        for ((pkg, browser) in browsers) for (id in browser.addressBars) {
            val field = input(pkg, android.text.InputType.TYPE_CLASS_TEXT).apply { viewIdResourceName = "$pkg:id/$id" }
            assertFalse("$pkg $id", service.loginField(field, hasPassword = true))
        }
    }

    @Test fun theKeyboardHearsOfANewWebsiteInEveryBrowser() {
        var heard = 0
        LoginFocusService.onPageChanged = { heard++ }
        for (pkg in listOf(chrome, samsung)) {
            val id = browsers.getValue(pkg).addressBars.first()
            heard = 0
            show(bar(pkg, id, "example.com/a")); service.noticePage(pkg)
            show(bar(pkg, id, "example.com/b")); service.noticePage(pkg)
            assertEquals(1, heard)
            show(bar(pkg, id, "other.example")); service.noticePage(pkg)
            assertEquals(2, heard)
        }
    }
}
