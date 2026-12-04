package app.hirz.vault

import org.junit.Assert.*
import org.junit.Test

class AutofillMatchingTest {
    @Test fun compatibilityBrowsersAndAddressParsing() {
        assertTrue("com.sec.android.app.sbrowser.beta" in autofillBrowsers)
        assertTrue("com.microsoft.bing" in autofillBrowsers)
        assertFalse("com.microsoft.bing.evil" in autofillBrowsers)
        assertEquals("login.amazon.com", compatibilityHost("https://login.amazon.com/ap/signin"))
        assertEquals("amazon.com", compatibilityHost("amazon.com/login"))
        assertNull(compatibilityHost("Search or enter URL"))
        assertNull(compatibilityHost("https://amazon.com@evil.com"))
        assertNull(compatibilityHost("javascript:alert(1)"))
    }

    @Test fun chromeSubdomainAndPublicSuffix() {
        assertTrue(sameSite("signin.amazon.co.uk", "www.amazon.co.uk"))
        assertFalse(sameSite("shop.github.io", "other.github.io"))
        assertFalse(sameSite("amazon.com.example.org", "amazon.com"))
    }
    @Test fun amazonFirstStep() {
        assertEquals("amazon.com", packageDomain("com.amazon.mShop.android.shopping", mapOf("com.amazon.mShop.android.shopping" to "amazon.com")))
        assertEquals(FieldKind.USERNAME, classifyField(listOf("emailAddress"), emptyMap(), 0, "password reset", true))
    }
    @Test fun packagePrefixDoesNotMatch() {
        assertNull(packageDomain("com.facebook.evil", mapOf("com.facebook.katana" to "facebook.com")))
    }
    @Test fun webViewAndManualFields() {
        assertEquals(FieldKind.OTP, classifyField(emptyList(), mapOf("autocomplete" to "one-time-code"), 2, "", false))
        assertEquals(FieldKind.PASSWORD, classifyField(emptyList(), emptyMap(), 0, "كلمة المرور", false))
        assertEquals(FieldKind.UNKNOWN, classifyField(emptyList(), emptyMap(), 0, "", true))
        assertNull(classifyField(emptyList(), emptyMap(), 0, "", false))
    }

    @Test fun excludesMessagingAndSearch() {
        assertTrue(excludedInput(0x41, emptyMap(), ""))
        assertTrue(excludedInput(1, mapOf("enterkeyhint" to "send"), ""))
        assertTrue(excludedInput(1, emptyMap(), "search_input"))
        assertFalse(excludedInput(1, emptyMap(), "email"))
    }

    @Test fun loginEvidenceWithoutDomainOrHints() {
        assertTrue(hasLoginEvidence(listOf(FieldKind.USERNAME), FieldKind.USERNAME, false))
        assertTrue(hasLoginEvidence(listOf(FieldKind.UNKNOWN, FieldKind.PASSWORD), FieldKind.UNKNOWN, false))
        assertTrue(hasLoginEvidence(listOf(FieldKind.UNKNOWN, FieldKind.USERNAME), FieldKind.UNKNOWN, true))
        assertFalse(hasLoginEvidence(listOf(FieldKind.UNKNOWN), FieldKind.UNKNOWN, true))
    }
}
