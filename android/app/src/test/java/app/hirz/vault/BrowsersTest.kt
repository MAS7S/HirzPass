package app.hirz.vault

import android.accessibilityservice.AccessibilityService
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
import java.io.File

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
}

/** Takes every browser of the list for a real one: a test cannot sign like it. */
class TestedDetection : LoginFocusService() {
    override fun verifiedBrowserPackage(pkg: String?) = pkg in browsers
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], shadows = [SearchableNode::class])
class BrowsersTest {
    private val res = File(System.getProperty("hirz.repo"), "android/app/src/main/res")
    private val chrome = "com.android.chrome"
    private val samsung = "com.sec.android.app.sbrowser"
    private val firefox = "org.mozilla.firefox"
    private val service by lazy { Robolectric.buildService(TestedDetection::class.java).get() }

    @After fun forget() { LoginFocusService.onPageChanged = null }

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
            AccessibilityWindowInfo.obtain().also { shadowOf(it).apply { setId(at + 1); setRoot(root); setActive(root === active); setFocused(root === focused) } }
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
