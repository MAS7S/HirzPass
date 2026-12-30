package app.hirz.vault

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LoginLabelTest {
    private val detector = LoginFocusService()

    @Test fun codexComposerIsNotALoginField() {
        assertFalse(detector.loginLabel("codex"))
        assertFalse(detector.loginLabel("write to codex"))
    }

    @Test fun loginAndVerificationLabelsStillMatch() {
        assertTrue(detector.loginLabel("email or username"))
        assertTrue(detector.loginLabel("verification code"))
        assertTrue(detector.loginLabel("كلمة المرور"))
    }

    @Test fun namesOfFieldsHaveWords() {
        for (name in listOf("user_name", "user-name", "email_address", "sign-in", "login_field", "e-mail", "otp_code"))
            assertTrue(name, detector.loginLabel(name))
    }

    @Test fun otherCodesAreNoLogin() {
        for (name in listOf("postal_code", "zip code", "country-code", "promo_code", "gift code", "رمز بريدي", "الرمز البريدي"))
            assertFalse(name, detector.loginLabel(name))
        assertTrue(detector.loginLabel("country code phone number"))
    }

    @Test fun emailAddressIsNotBrowserToolbar() {
        val field = android.view.accessibility.AccessibilityNodeInfo.obtain()
        try {
            field.hintText = "Email address"
            field.viewIdResourceName = "com.sec.android.app.sbrowser:id/email_address"
            field.inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS
            assertFalse(detector.browserAddress(field))
            field.viewIdResourceName = "com.sec.android.app.sbrowser:id/location_bar_edit_text"
            assertTrue(detector.browserAddress(field))
        } finally { field.recycle() }
    }
}
