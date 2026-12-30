package app.hirz.vault

import android.view.accessibility.AccessibilityNodeInfo

/** A browser that HirzPass trusts to say which website it shows. */
internal class Browser(
    /** SHA-256 of the keys that sign its releases. */
    val signatures: Set<String>,
    /** The views of its address bar, the best one first. */
    val addressBars: List<String>,
    /** Newer versions draw their toolbar without views (Firefox). See [taggedAddressIn]. */
    val tagged: Boolean = false,
)

private fun browser(signature: String, vararg addressBars: String) = Browser(setOf(signature), addressBars.toList())
private fun chromium(vararg signatures: String) = Browser(signatures.toSet(), listOf("url_bar"))
private fun mozilla(signature: String, vararg older: String) = Browser(setOf(signature),
    listOf("mozac_browser_toolbar_url_view", "mozac_browser_toolbar_edit_url_view", *older), tagged = true)

private const val CHROMIUM = "C6ADB8B83C6D4C17D292AFDE56FD488A51D316FF8F2C11C5410223BFF8A7DBB3"
private const val CHROME_TESTING = "3D7A1223019AA39D9EA0E3436AB7C0896BFB4FB679F4DE5FE7C23F326C8F994A"
private const val EDGE = "01E1999710A82C2749B4D50C445DC85D670B6136089D0A766A73827C82A1EAC9"
private const val BRAVE = "9C2DB70513515FDBFBBC585B3EDF3D7123D4DC67C94FFD306361C1D79BBF18AC"
private const val VIVALDI = "E8A78544655BA8C09817F732768F5689B1662EC4B2BC5A0BC0EC138D33CA3D1E"
private const val OPERA = "5D6AFBF87F652AF04647ADA0DF634CF22370900B164B09D50BD23AA2CB5285B8"
private const val OPERA_MINI = "57ACBC525F1B2EBD19196CD6F014397CC910FD18841E0AE850FEBC3E1E593FF2"
private const val SAMSUNG = "34DF0E7A9F1CF1892E45C056B4973CD81CCF148A4050D11AEA4AC5A65F900A42"
private const val FIREFOX = "A78B62A5165B4494B2FEAD9E76A280D22D937FEE6251AECE599446B2EA319B04"
private const val FOCUS = "6203A473BE36D64EE37F87FA500EDBC79EAB930610AB9B9FA4CA7D5C1F1B4FFC"
private val samsungBars = arrayOf("location_bar_edit_text", "url_bar", "location_bar", "location_bar_text")

/**
 * The one list of browsers, for autofill, the HirzPass keyboard and the detection of login fields. The signatures are those
 * of Google's list of privileged browsers (res/raw/privileged_apps.json), and res/xml/autofill_service_config.xml names the
 * same packages: BrowsersTest compares all three. Leave out a browser whose address bar can show the title of a page.
 */
internal val browsers: Map<String, Browser> = mapOf(
    "com.android.chrome" to chromium("F0FD6C5B410F25CB25C3B53346C8972FAE30F8EE7411DF910480AD6B2D60DB83"),
    "com.chrome.beta" to chromium("DA633D34B69E63AE2103B49D53CE052FC5F7F3C53AAB94FDC2A208BDFD14249C", CHROME_TESTING),
    "com.chrome.dev" to chromium("9044EE5FEE4BBC5E21DD44665431C4EB1F1F71A32716A0BC927BCBB39233CABF", CHROME_TESTING),
    "com.chrome.canary" to chromium("2019DFA1FB23EFBF70C5BCD1443C5BEAB04F3F2FF4366E9AC1E3457639A24CFC"),
    "org.chromium.chrome" to chromium(CHROMIUM),
    "app.vanadium.browser" to chromium(CHROMIUM),
    "com.microsoft.emmx" to chromium(EDGE),
    "com.microsoft.emmx.beta" to chromium(EDGE),
    "com.microsoft.emmx.dev" to chromium(EDGE),
    "com.microsoft.emmx.canary" to chromium(EDGE),
    "com.brave.browser" to chromium(BRAVE),
    "com.brave.browser_beta" to chromium(BRAVE),
    "com.brave.browser_nightly" to chromium(BRAVE),
    "com.vivaldi.browser" to chromium(VIVALDI),
    "com.vivaldi.browser.snapshot" to chromium(VIVALDI),
    "com.vivaldi.browser.sopranos" to chromium(VIVALDI),
    "com.naver.whale" to chromium("0B8B8523BB4AEFFA346E4BDD4FBF7D193450569AA14AAAD4ADFD94A3F7B227BB"),
    "com.opera.browser" to browser(OPERA, "url_field", "url_bar"),
    "com.opera.browser.beta" to browser(OPERA, "url_field", "url_bar"),
    "com.opera.mini.native" to browser(OPERA_MINI, "url_field", "url_bar"),
    "com.opera.mini.native.beta" to browser(OPERA_MINI, "url_field", "url_bar"),
    "com.sec.android.app.sbrowser" to browser(SAMSUNG, *samsungBars),
    "com.sec.android.app.sbrowser.beta" to browser(SAMSUNG, *samsungBars),
    "com.duckduckgo.mobile.android" to
        browser("BB7BB31C573C46A1DA7FC5C528A6ACF432108456FEEC50810C7F33694EB3D2D4", "omnibarTextInput"),
    "org.mozilla.firefox" to mozilla(FIREFOX),
    "org.mozilla.firefox_beta" to mozilla(FIREFOX),
    "org.mozilla.fenix" to mozilla("5004779088E7F988D5BC5CC5F8798FEBF4F8CD084A1B2A46EFD4C8EE4AEAF211"),
    "org.mozilla.focus" to mozilla(FOCUS, "display_url"),
    "org.mozilla.focus.beta" to mozilla(FOCUS, "display_url"),
    "org.mozilla.focus.nightly" to mozilla(FOCUS, "display_url"),
    "org.mozilla.klar" to mozilla(FOCUS, "display_url"),
)

internal fun isVerifiedBrowser(pkg: String?, signature: String?): Boolean =
    signature != null && browsers[pkg]?.signatures?.any { it.equals(signature, ignoreCase = true) } == true

// Marks that only set the direction of the text around an address.
private const val DIRECTION_MARKS = "\u200E\u200F\u061C\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069"

/**
 * The HTTPS address that an address bar shows. Null when [text] is no address. Empty when it is one that must not be used:
 * it is not HTTPS, or something follows it. Chrome writes its warning about a page that is not secure behind the address,
 * so such a text is refused and never cut off.
 */
internal fun addressIn(text: String?): String? {
    val shown = text?.trim { it.isWhitespace() || it in DIRECTION_MARKS }.orEmpty()
    if (compatibilityHost(shown) != null) return shown
    val first = shown.takeWhile { !it.isWhitespace() }.trimEnd('.', ',', ';', ':')
    return if (shown.startsWith("http:", ignoreCase = true) || compatibilityHost(first) != null) "" else null
}

private const val TAGGED_ADDRESS = "ADDRESSBAR_URL_BOX"
private const val TAGGED_NOT_SECURE = "browser.toolbar.site.info.insecure.connection"
private val taggedText = Regex("""^ (\S+)\. \S.*$""")

/**
 * Firefox describes its address bar as "<title of the page> <address>. <hint>". The page chooses its title, so only a text
 * without a title counts. That one starts with the space.
 */
internal fun taggedAddressIn(description: String?): String? =
    taggedText.find(description.orEmpty())?.let { addressIn(it.groupValues[1]) }

internal fun isWebContent(node: AccessibilityNodeInfo) = node.className?.contains("WebView", ignoreCase = true) == true

/**
 * The address in the address bar of the window that the owner types in. Null when that window shows none, when it is not HTTPS,
 * and when one of the [others] shows a different website. The others can only refuse: a page can hide its own address, and the
 * one of another window must never stand in for it. Text outside the address bar never counts: a page chooses the title of its tab.
 */
internal fun Browser.address(pkg: String, typed: AccessibilityNodeInfo?, others: List<AccessibilityNodeInfo>): String? {
    val address = typed?.let { shown(pkg, it) }?.takeIf { it.isNotEmpty() } ?: return null
    return address.takeIf { agree(pkg, compatibilityHost(address), others) }
}

/** What the address bar of this one window shows. Empty for an address that must not be used. */
internal fun Browser.shown(pkg: String, window: AccessibilityNodeInfo): String? =
    addressBar(pkg, window) ?: if (tagged) taggedBar(window) else null

internal fun Browser.agree(pkg: String, host: String?, others: List<AccessibilityNodeInfo>) =
    others.mapNotNull { shown(pkg, it) }.all { compatibilityHost(it) == host }

/**
 * Where the owner types in a browser. [host] is the website when all windows agree, and only this one offers accounts. [shown] is
 * the website of the [window] in use alone. Not [detected]: the detection is off, so nothing is known.
 */
internal data class BrowserPage(val host: String?, val shown: String?, val window: Int?, val detected: Boolean = true) {
    val site get() = host ?: shown

    /** False when [now] is surely another window or another website. */
    fun sameAs(now: BrowserPage) = (window == null || now.window == null || window == now.window) &&
        (site == null || now.site == null || site == now.site)

    companion object { val OFF = BrowserPage(null, null, null, detected = false) }
}

private fun Browser.addressBar(pkg: String, window: AccessibilityNodeInfo): String? {
    for (id in addressBars) {
        val nodes = window.findAccessibilityNodeInfosByViewId("$pkg:id/$id")
        try {
            for (node in nodes) {
                // While the owner types in it, it does not name the page.
                if (!node.isFocused && node.isVisibleToUser)
                    (addressIn(node.text?.toString()) ?: addressIn(node.contentDescription?.toString()))?.let { return it }
            }
        } finally { nodes.forEach { it.recycle() } }
    }
    return null
}

// Android cannot search for these names, so this looks at the toolbar itself. A page can give its parts any name, so the
// search never goes into one.
private fun taggedBar(window: AccessibilityNodeInfo): String? {
    var address: String? = null
    var secure = true
    var left = 500
    fun search(node: AccessibilityNodeInfo, depth: Int) {
        if (!node.isVisibleToUser || isWebContent(node)) return
        // The warning could be in the part that was not read.
        if (--left < 0 || depth > 40) { secure = false; return }
        when (node.viewIdResourceName) {
            TAGGED_ADDRESS -> address = taggedAddressIn(node.contentDescription?.toString())
            TAGGED_NOT_SECURE -> secure = false
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try { search(child, depth + 1) } finally { child.recycle() }
        }
    }
    search(window, 0)
    return address?.let { if (secure) it else "" }
}
