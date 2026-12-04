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
