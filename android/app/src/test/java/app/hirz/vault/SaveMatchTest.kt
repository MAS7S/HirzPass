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
}
