package app.hirz.vault

import org.junit.Assert.*
import org.junit.Test

class AutofillDomainsTest {
    @Test fun defaultMatchesSubdomainsWithinTheSameRegistrableDomain() {
        assertTrue(matchesAutofillHost("amazon.com", "signin.amazon.com", emptySet()))
        assertTrue(matchesAutofillHost("login.example.co.uk", "shop.example.co.uk", emptySet()))
        assertFalse(matchesAutofillHost("amazon.com", "amazon.com.example.org", emptySet()))
        assertFalse(matchesAutofillHost("one.github.io", "two.github.io", emptySet()))
    }

    @Test fun disablingSubdomainsRequiresExactNormalizedHost() {
        val strict = setOf("amazon.com")
        assertTrue(matchesAutofillHost("Login.Amazon.com.", "login.amazon.com", strict))
        assertFalse(matchesAutofillHost("login.amazon.com", "shop.amazon.com", strict))
        assertFalse(matchesAutofillHost("amazon.com", "login.amazon.com", strict))
        assertTrue(matchesAutofillHost("apple.com", "id.apple.com", strict))
        assertEquals("example.co.uk", registrableAutofillDomain("login.example.co.uk"))
        assertNull(registrableAutofillDomain("co.uk"))
    }
}
