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

    @Test fun theChosenAccountWaitsWhileTheWebsiteIsNotKnown() {
        val choice = AccountChoice()
        choice.make("B", "me", "bank.example")
        assertTrue(choice.countsOn("bank.example"))
        // The search of the keyboard is closing: no account may count for a page that nobody knows, however often this looks.
        assertFalse(choice.countsOn(null))
        assertFalse(choice.countsOn(null))
        assertEquals("B", choice.id)
        assertTrue(choice.countsOn("bank.example"))
    }

    @Test fun theChosenAccountNeverCountsOnAnotherWebsite() {
        val choice = AccountChoice()
        choice.make("B", "me", "bank.example")
        assertFalse(choice.countsOn(null))
        assertFalse(choice.countsOn("evil.example"))
        assertNull(choice.id)
        assertFalse(choice.countsOn("bank.example"))
        // In an app there is no website at all.
        choice.make("C", "me", null)
        assertTrue(choice.countsOn(null))
        assertFalse(choice.countsOn("evil.example"))
    }
}
