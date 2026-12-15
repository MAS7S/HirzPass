package app.hirz.vault

import org.junit.Assert.*
import org.junit.Test

class AutofillDomainsTest {
    @Test fun defaultRequiresStrictNormalizedHostWithWwwEquivalence() {
        assertTrue(matchesAutofillHost("Login.Amazon.com.", "login.amazon.com", emptySet()))
        assertTrue(matchesAutofillHost("amazon.com", "www.amazon.com", emptySet()))
        assertTrue(matchesAutofillHost("www.amazon.com", "amazon.com", emptySet()))
        assertTrue(matchesAutofillHost("www.example.co.uk", "example.co.uk", emptySet()))
        assertFalse(matchesAutofillHost("amazon.com", "signin.amazon.com", emptySet()))
        assertFalse(matchesAutofillHost("login.amazon.com", "shop.amazon.com", emptySet()))
        assertFalse(matchesAutofillHost("login.example.co.uk", "shop.example.co.uk", emptySet()))
        assertFalse(matchesAutofillHost("www.github.io", "github.io", emptySet()))
        assertFalse(matchesAutofillHost("amazon.com", "amazon.com.example.org", emptySet()))
        assertFalse(matchesAutofillHost("one.github.io", "two.github.io", emptySet()))
    }

    @Test fun enablingSubdomainsManuallyAllowsSubdomainMatchingOnlyForSelectedDomain() {
        val enabled = setOf("amazon.com", "example.co.uk")
        assertTrue(matchesAutofillHost("amazon.com", "signin.amazon.com", enabled))
        assertTrue(matchesAutofillHost("login.example.co.uk", "shop.example.co.uk", enabled))
        assertFalse(matchesAutofillHost("apple.com", "id.apple.com", enabled))
        assertTrue(matchesAutofillHost("apple.com", "www.apple.com", enabled))
        assertFalse(matchesAutofillHost("amazon.com", "amazon.com.example.org", enabled))
        assertFalse(matchesAutofillHost("one.github.io", "two.github.io", enabled))
        assertEquals("example.co.uk", registrableAutofillDomain("login.example.co.uk"))
        assertNull(registrableAutofillDomain("co.uk"))
    }
}
