package app.hirz.vault

import org.junit.Assert.*
import org.junit.Test

class AutofillMatchingTest {
    @Test fun compatibilityBrowsersAndAddressParsing() {
        assertTrue("com.sec.android.app.sbrowser.beta" in browsers)
        assertFalse("com.microsoft.bing" in browsers)
        assertFalse("com.microsoft.bing.evil" in browsers)
        assertEquals("login.amazon.com", compatibilityHost("https://login.amazon.com/ap/signin"))
        assertEquals("amazon.com", compatibilityHost("amazon.com/login"))
        assertNull(compatibilityHost("Search or enter URL"))
        assertNull(compatibilityHost("https://amazon.com@evil.com"))
        assertNull(compatibilityHost("javascript:alert(1)"))
        assertNull(compatibilityHost("http://login.amazon.com/ap/signin"))
        assertNull(compatibilityHost("HTTP://amazon.com"))
        assertNull(compatibilityHost("http:amazon.com"))
        assertEquals("login.amazon.com/ap/signin", normalizeHttpsPage("https://login.amazon.com/ap/signin"))
        assertNull(normalizeHttpsPage("http://login.amazon.com/ap/signin"))
    }

    @Test fun browserVerificationAndHttpsOriginGuards() {
        val chromeSig = "F0FD6C5B410F25CB25C3B53346C8972FAE30F8EE7411DF910480AD6B2D60DB83"
        assertTrue(isVerifiedBrowser("com.android.chrome", chromeSig))
        assertFalse(isVerifiedBrowser("com.android.chrome", "0".repeat(64)))
        assertFalse(isVerifiedBrowser("com.microsoft.bing", chromeSig))
        assertFalse(isVerifiedBrowser("com.evil.sbrowser", chromeSig))

        assertEquals("example.com", resolveWebOrigin("Example.COM", "https", null, sdkInt = 34))
        assertEquals("", resolveWebOrigin("example.com", "http", null, sdkInt = 34))
        assertEquals("", resolveWebOrigin(null, "http", "parent.example.com", sdkInt = 34))
        assertEquals("", resolveWebOrigin("example.com", null, null, sdkInt = 34))
        assertEquals("", resolveWebOrigin("", "https", "parent.example.com", sdkInt = 34))
        assertEquals("parent.example.com", resolveWebOrigin(null, null, "parent.example.com", sdkInt = 34))

        // Without a scheme, only the address bar can say HTTPS, and only about its own website.
        fun origin(domain: String, address: String?, scheme: String? = null) = resolveWebOrigin(domain, scheme, null, 34, address)
        assertEquals("login.example.com", origin("login.example.com", "www.example.com"))
        assertEquals("", origin("bank.com", "evil.com"))
        assertEquals("", origin("one.github.io", "two.github.io"))
        assertEquals("", origin("example.com", "example.com", "http"))

        assertEquals("example.com", resolveAutofillBrowserHost("example.com", "bar.example.com"))
        assertEquals("bar.example.com", resolveAutofillBrowserHost(null, "bar.example.com"))
        assertNull(resolveAutofillBrowserHost("", "bar.example.com"))
    }

    @Test fun fillBothPostDelayRechecksPasswordFieldAndDomain() {
        assertTrue(
            isFillBothPostDelayValid(
                sameWindowPackage = true,
                refreshed = true,
                nodePackage = "com.android.chrome",
                targetPackage = "com.android.chrome",
                visible = true,
                editable = true,
                isPassword = true,
                requireHostMatch = true,
                initialHost = "login.amazon.com",
                currentHost = "login.amazon.com",
            )
        )
        assertFalse(
            isFillBothPostDelayValid(
                sameWindowPackage = true,
                refreshed = true,
                nodePackage = "com.android.chrome",
                targetPackage = "com.android.chrome",
                visible = true,
                editable = true,
                isPassword = false,
                requireHostMatch = true,
                initialHost = "login.amazon.com",
                currentHost = "login.amazon.com",
            )
        )
        assertFalse(
            isFillBothPostDelayValid(
                sameWindowPackage = true,
                refreshed = true,
                nodePackage = "com.android.chrome",
                targetPackage = "com.android.chrome",
                visible = true,
                editable = true,
                isPassword = true,
                requireHostMatch = true,
                initialHost = "login.amazon.com",
                currentHost = "evil.example",
            )
        )
        assertFalse(
            isFillBothPostDelayValid(
                sameWindowPackage = true,
                refreshed = true,
                nodePackage = "com.android.chrome",
                targetPackage = "com.android.chrome",
                visible = true,
                editable = true,
                isPassword = true,
                requireHostMatch = true,
                initialHost = "login.amazon.com",
                currentHost = null,
            )
        )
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
