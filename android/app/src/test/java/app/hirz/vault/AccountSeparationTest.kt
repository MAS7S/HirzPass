package app.hirz.vault

import android.content.Context
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Autofill holds the vault of one account. What it does for that account never touches the others. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AccountSeparationTest {
    private val context = RuntimeEnvironment.getApplication()
    private val prefs = context.getSharedPreferences(NativeVault.PREFS_NAME, Context.MODE_PRIVATE)

    private fun waiting(profile: String) =
        JSONObject().put("profile", profile).put("wrapped", "w").put("data", "d").toString()

    @Before
    fun twoAccountsWithWaitingLogins() {
        prefs.edit().clear()
            .putString("profile", "vault-a").putString("account", "").putString("keys", "k")
            .putString("records", "r").putString("wrapped", "w")
            .putString("pending.a", waiting("vault-a")).putString("pending.b", waiting("vault-b"))
            .putString("pending.old", "not json").putString("passkey.b", waiting("vault-b"))
            .commit()
    }

    private val waitingLogins = setOf("pending.a", "pending.b", "pending.old", "passkey.b")

    @Test
    fun loggingOutStopsAutofillAndDeletesNoWaitingLogin() {
        NativeVault.clear(context)
        assertEquals(waitingLogins, prefs.all.keys)
    }

    @Test
    fun aStartKeepsTheSnapshotOfTheCurrentAccount() {
        val before = prefs.all
        NativeVault.keepSnapshotOf(context, setOf("vault-a", "vault-c"))
        assertEquals(before, prefs.all)
    }

    @Test
    fun aStartDropsTheSnapshotOfAnotherAccount() {
        NativeVault.keepSnapshotOf(context, setOf("vault-b"))
        assertEquals(waitingLogins, prefs.all.keys)
        assertEquals(null, NativeVault.activeProfile(context))
    }

    @Test
    fun aStartWithoutAnAccountDropsTheSnapshot() {
        NativeVault.keepSnapshotOf(context, emptySet())
        assertEquals(waitingLogins, prefs.all.keys)
    }

    @Test
    fun switchingAccountsStopsAutofillAndKeepsWhatWaits() {
        NativeVault.invalidateSnapshot(context, "vault-a")
        assertEquals(setOf("pending.a", "pending.b", "pending.old", "passkey.b"), prefs.all.keys)
        assertTrue(NativeVault.isWaiting(context, "vault-a"))
        assertTrue(NativeVault.isWaiting(context, "vault-b"))
        assertFalse(NativeVault.isWaiting(context, "vault-c"))
        assertFalse(NativeVault.isWaiting(context, ""))
    }

    @Test
    fun domainChoicesBelongToOneAccountAndTheFirstKeepsItsOldOnes() {
        context.getSharedPreferences("autofill-domain-settings", Context.MODE_PRIVATE).edit().clear()
            .putStringSet("subdomain_domains", setOf("amazon.com")).commit()
        assertEquals(setOf("amazon.com"), AutofillDomains.subdomainDomains(context))
        assertTrue(AutofillDomains.subdomainDomains(context, "second").isEmpty())

        assertTrue(AutofillDomains.setEnabled(context, "example.org", true, "second"))
        prefs.edit().putString("account", "second").commit()
        assertEquals(setOf("example.org"), AutofillDomains.subdomainDomains(context))
        assertEquals(setOf("amazon.com"), AutofillDomains.subdomainDomains(context, ""))

        assertTrue(AutofillDomains.forget(context, "second"))
        assertTrue(AutofillDomains.subdomainDomains(context).isEmpty())
        assertEquals(setOf("amazon.com"), AutofillDomains.subdomainDomains(context, ""))
    }
}
