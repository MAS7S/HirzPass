package app.hirz.vault

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SaveMatchTest {
    private val index = JSONArray("""[
      {"id":"amazon","login":"buyer@example.org","hosts":["www.amazon.com"]},
      {"id":"other","login":"buyer@example.org","hosts":["example.org"]}
    ]""")

    @Test fun matchesExistingAmazonAccountByUsernameAndSite() {
        assertEquals("amazon", matchingSavedAccount(index, "buyer@example.org", "amazon.com", "com.android.chrome", null, true))
        assertNull(matchingSavedAccount(index, "other@example.org", "amazon.com", "com.android.chrome", null, true))
    }

    @Test fun avoidsAmbiguousAndUnverifiedUpdates() {
        assertNull(matchingSavedAccount(JSONArray("""[{"id":"a","login":"same","hosts":["amazon.com"]},
            {"id":"b","login":"same","hosts":["amazon.com"]}]"""), "same", "amazon.com", "com.android.chrome", null, true))
        assertNull(matchingSavedAccount(index, "buyer@example.org", null, "com.android.chrome", null, true))
    }

    /** On a website inside an app, the account has to be of that website too. */
    @Test fun aWebsiteInsideAnAppMustBeTheOneOfTheAccount() {
        val linked = JSONArray("""[{"id":"a","login":"me","hosts":["example.com"],"apps":[{"pkg":"app","signature":"s"}]}]""")
        fun match(page: String?, host: String? = null) = matchingSavedAccount(linked, "me", host, "app", "s", false, page)
        assertEquals("a", match(null))
        assertEquals("a", match("login.example.com"))
        assertNull(match("evil.example"))
        assertNull("an account of another website", match("app.example", "app.example"))
        linked.getJSONObject(0).put("hosts", JSONArray())
        assertEquals("saved in the app, now on its website", "a", match("app.example", "app.example"))
        assertNull(match("evil.example"))
    }
}
