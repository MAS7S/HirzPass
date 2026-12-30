package app.hirz.vault

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import android.text.InputType
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class KeyboardAccountTest {
    @Test fun visibleAmazonPasswordStillSelectsPasswordFromSearch() {
        val webText = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT
        assertTrue(keyboardPasswordField(webText, "Amazon password"))
        assertTrue(keyboardPasswordField(webText, "ap_password"))
        assertFalse(keyboardPasswordField(webText, "Email address"))
        assertTrue(keyboardPasswordField(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD, ""))
    }

    @Test fun manualSwitchBlocksBothAutomaticTriggersUntilAnotherAppOpens() {
        val choice = ManualKeyboardOverride()
        val chrome = "com.android.chrome"
        choice.pause(chrome)
        assertTrue(choice.blocks(chrome))
        choice.onForegroundApp(chrome)
        assertTrue(choice.blocks(chrome))
        choice.onForegroundApp("com.sec.android.app.sbrowser")
        assertFalse(choice.blocks(chrome))
    }

    @Test fun manualSwitchStaysOnSameBrowserPageAndClearsOnNavigationOrReload() {
        val choice = ManualKeyboardOverride()
        val chrome = "com.android.chrome"
        choice.pause(chrome, "amazon.com/sign-in")
        choice.onBrowserPage(chrome, null)
        choice.onBrowserPage(chrome, "amazon.com/sign-in")
        assertTrue(choice.blocks(chrome))
        choice.onBrowserPage(chrome, "amazon.com/account")
        assertFalse(choice.blocks(chrome))
        choice.pause(chrome, "amazon.com/account")
        choice.onBrowserPage(chrome, "amazon.com/account", reloaded = true)
        assertFalse(choice.blocks(chrome))
    }

    @Test fun passwordAccountPrecedesPasskeyOnlyAccountForSameSite() {
        val passkey = JSONObject().put("id", "passkey").put("username", "user").put("password", "")
        val password = JSONObject().put("id", "password").put("username", "user").put("password", "fixture")
        val ranked = rankedKeyboardAccounts(listOf(passkey, password), mapOf("passkey" to 1, "password" to 1))
        assertEquals("password", ranked.first().getString("id"))
        assertEquals("fixture", ranked.first().getString("password"))
    }

    @Test fun passwordDoesNotOverrideApplicationMatchPriority() {
        val linked = JSONObject().put("id", "linked").put("password", "")
        val other = JSONObject().put("id", "other").put("password", "fixture")
        val ranked = rankedKeyboardAccounts(listOf(other, linked), mapOf("linked" to 0, "other" to 2))
        assertEquals("linked", ranked.first().getString("id"))
    }

    private val chrome = "com.android.chrome"
    private val unknown = BrowserPage(null, null, null)
    private fun website(host: String, window: Int = 1) = BrowserPage(host, host, window)
    /** Another window shows a different website. */
    private fun beside(host: String, window: Int) = BrowserPage(null, host, window)
    private fun picked(page: BrowserPage?, last: String? = null, app: String = chrome) =
        AccountChoice().apply { make("B", "me", app, page, 0, last) }

    @Test fun theChosenAccountWaitsWhileTheWebsiteIsNotKnown() {
        val choice = picked(website("bank.example"))
        assertTrue(choice.countsOn(chrome, website("bank.example"), 1))
        // The search of the keyboard is closing: no account may count for a page that nobody knows, however often this looks.
        for (page in listOf(unknown, unknown, BrowserPage(null, null, 1), BrowserPage.OFF)) assertFalse(choice.countsOn(chrome, page, 1))
        assertEquals("B", choice.id)
        assertTrue(choice.countsOn(chrome, website("bank.example"), 1))
    }

    @Test fun theChosenAccountNeverCountsOnAnotherWebsite() {
        for (other in listOf(website("evil.example"), beside("evil.example", 1), beside("evil.example", 2))) {
            val choice = picked(website("bank.example"))
            assertFalse(choice.countsOn(chrome, unknown, 1))
            assertFalse(choice.countsOn(chrome, other, 1))
            assertNull(choice.id)
            assertFalse(choice.countsOn(chrome, website("bank.example"), 1))
        }
    }

    /** Two windows of Chrome side by side: the password of GitHub was filled into the other website. */
    @Test fun inASplitScreenTheAccountStaysInItsWindow() {
        val choice = picked(beside("github.com", 1), last = "github.com")
        assertTrue(choice.countsOn(chrome, beside("github.com", 1), 1))
        assertFalse(choice.countsOn(chrome, beside("github.com", 2), 1)) // The same website, but it was not picked there.
        assertTrue(choice.countsOn(chrome, beside("github.com", 1), 1))
        assertFalse(choice.countsOn(chrome, BrowserPage(null, null, 2), 1)) // The other window hides its address.
        assertFalse(choice.countsOn(chrome, unknown, 1))
        assertFalse(choice.countsOn(chrome, beside("auth.wikimedia.org", 2), 1))
        assertNull(choice.id)
        assertFalse(choice.countsOn(chrome, beside("github.com", 1), 1))
    }

    /** The owner picks again while the autofill list of Android hides the website. */
    @Test fun anAccountPickedWhileTheWebsiteIsHiddenStays() {
        val choice = picked(unknown, last = "github.com")
        assertFalse(choice.countsOn(chrome, unknown, 1))
        assertTrue(choice.countsOn(chrome, website("github.com"), 1))
        assertFalse(choice.countsOn(chrome, unknown, 1))
        assertTrue(choice.countsOn(chrome, website("github.com"), 1))
        val moved = picked(unknown, last = "github.com")
        assertFalse(moved.countsOn(chrome, website("evil.example"), 1))
        assertNull(moved.id)
    }

    @Test fun aWindowWithoutAnAddressKeepsTheAccountForAMinute() {
        val hidden = BrowserPage(null, null, 1)
        val choice = picked(hidden)
        assertTrue(choice.countsOn(chrome, hidden, 59_999))
        assertFalse(choice.countsOn(chrome, BrowserPage(null, null, 2), 1))
        assertFalse(choice.countsOn(chrome, hidden, 60_000))
    }

    @Test fun withoutTheDetectionTheAccountStaysForAMinute() {
        val choice = picked(BrowserPage.OFF)
        assertTrue(choice.countsOn(chrome, BrowserPage.OFF, 59_999))
        assertFalse(choice.countsOn(chrome, BrowserPage.OFF, 60_000))
        assertFalse(choice.countsOn(chrome, unknown, 1))
    }

    /** The next field can be in another window or on another website, and nobody would know. */
    @Test fun withoutTheDetectionTheAccountEndsWithTheField() {
        val keyboard = org.robolectric.Robolectric.buildService(HirzKeyboardService::class.java).get()
        fun field(name: String) = HirzKeyboardService::class.java.getDeclaredField(name).apply { isAccessible = true }
        val choice = field("choice").get(keyboard) as AccountChoice
        val editor = android.view.inputmethod.EditorInfo().apply { packageName = chrome; inputType = InputType.TYPE_CLASS_TEXT }
        fun moveOn(page: BrowserPage?, restarting: Boolean, pending: String? = null): Pair<String?, Any?> {
            choice.make("B", "me", chrome, page, 0)
            field("selected").set(keyboard, JSONObject().put("id", "B"))
            field("pendingAccountId").set(keyboard, pending)
            keyboard.onStartInput(editor, restarting)
            return choice.id to field("selected").get(keyboard)
        }
        for (restarting in listOf(true, false)) assertEquals(null to null, moveOn(BrowserPage.OFF, restarting))
        // The search is just closing, and its account is not filled yet.
        assertEquals("B", moveOn(BrowserPage.OFF, restarting = true, pending = "B").first)
        // Here the website, the window or the app decides.
        for (page in listOf(website("github.com"), unknown, null)) assertEquals("B", moveOn(page, restarting = true).first)
    }

    @Test fun afterUnlockingTheKeyboardAsksToBeShownUntilItStays() {
        val looper = org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper())
        var shown = true
        var asked = 0
        val back = KeyboardReturn(android.os.Handler(android.os.Looper.getMainLooper()), { shown }) { asked++; if (asked == 3) shown = true }
        back.start()
        looper.idleFor(java.time.Duration.ofMillis(300))
        shown = false // The app got the focus back, and Android hid the keyboard.
        looper.idleFor(java.time.Duration.ofSeconds(5))
        assertEquals(3, asked)
        shown = false // Now the owner closed it.
        looper.idleFor(java.time.Duration.ofSeconds(5))
        assertEquals(3, asked)
        // An app that does not want it is not asked forever.
        val refused = KeyboardReturn(android.os.Handler(android.os.Looper.getMainLooper()), { false }) { asked++ }
        asked = 0
        refused.start()
        looper.idleFor(java.time.Duration.ofSeconds(10))
        assertEquals(30, asked)
    }

    @Test fun anotherWindowOrWebsiteStopsTheSearchFromFilling() {
        assertFalse(website("github.com", 1).sameAs(website("github.com", 2)))
        assertFalse(website("github.com").sameAs(website("evil.example")))
        assertFalse(beside("github.com", 1).sameAs(beside("evil.example", 1)))
        assertTrue(website("github.com").sameAs(beside("github.com", 1)))
        assertTrue(unknown.sameAs(website("github.com")))
    }

    @Test fun theSearchFillsBothFieldsOnlyForThisWebsite() {
        assertEquals("both", searchFillField(passwordField = false, matches = true))
        assertEquals("username", searchFillField(passwordField = false, matches = false))
        assertEquals("password", searchFillField(passwordField = true, matches = true))
    }

    @Test fun anAccountPickedInAnAppStaysInThatApp() {
        val choice = picked(null, app = "com.example")
        assertTrue(choice.countsOn("com.example", null, 1_000_000))
        assertFalse(choice.countsOn("com.other", null, 1))
        for (page in listOf(website("evil.example"), unknown, BrowserPage.OFF)) assertFalse(choice.countsOn(chrome, page, 1))
        assertFalse(picked(BrowserPage.OFF).countsOn("com.example", null, 1))
    }
}
