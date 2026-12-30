package app.hirz.vault

import java.security.GeneralSecurityException
import java.security.Security
import java.time.Duration
import javax.crypto.Cipher
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock

/** Every test has a phone of its own, but [VaultDatabase.of] would keep the database of the first one. */
internal fun newPhone() = VaultDatabase::class.java.getDeclaredField("shared").apply { isAccessible = true }.set(null, null)

/** The parts of saving a passkey that need no native library. PasskeySaveChecks has the rest, for a phone. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PasskeySaveTest {
    private val context = RuntimeEnvironment.getApplication()
    private val prefs = context.getSharedPreferences(NativeVault.PREFS_NAME, 0)
    private val tap = context.getSharedPreferences("passkey-tap", 0)
    private lateinit var vault: NativeVault
    private val account get() = JSONObject().put("type", "password").put("title", "web").put("username", "web").put("password", "")
        .put("url", "https://example.org").put("siteKey", JSONObject().put("rp", "example.org").put("id", "key"))

    @Before fun emptyPhone() {
        newPhone()
        FakeKeys.entries.clear()
        FakeKeys.locked = false
        Security.addProvider(FakeKeys())
        vault = NativeVault(context)
        vault.replace("one", JSONArray(), JSONArray())
    }

    @After fun removeKeys() {
        FillMemory.clear()
        prefs.edit().clear().commit()
        VaultDatabase.of(context).forget(context)
        Security.removeProvider("AndroidKeyStore")
    }

    @Test fun cancellingAndSavingNeverHappenTogether() {
        val gate = SaveGate()
        assertTrue(gate.save())
        assertFalse(gate.leave())
        assertFalse(gate.save())
        gate.reopen()
        assertTrue(gate.leave())
        assertFalse(gate.save())
        assertTrue(gate.leave())
        val saved = SaveGate().apply { save(); end() }
        assertTrue(saved.leave())
        repeat(200) {
            val race = SaveGate()
            val results = java.util.Collections.synchronizedList(ArrayList<Boolean>())
            listOf(race::save, race::leave).map { kotlin.concurrent.thread { results += it() } }.forEach(Thread::join)
            assertEquals(1, results.count { it })
        }
    }

    /** Back closes the window only while nothing is being saved. */
    @Test fun backWaitsForAPasskeyThatIsBeingSaved() {
        val activity = Robolectric.buildActivity(SiteCredentialAuth::class.java).create().get()
        val gate = activity.gate
        assertTrue(gate.save())
        activity.finish() // What Android calls for Back. PasskeySaveTest for the phone presses the key itself.
        assertFalse(activity.isFinishing)
        gate.reopen()
        activity.finish()
        assertTrue(activity.isFinishing)
        assertFalse(gate.save())
    }

    /** Android can end the window without asking it. The website hears nothing then, so nothing may be saved after that. */
    @Test fun aWindowThatAndroidEndsSavesNothingAnyMore() {
        val window = Robolectric.buildActivity(SiteCredentialAuth::class.java).create()
        val gate = window.get().gate
        window.destroy()
        assertFalse(gate.save())
        // The usual changes do not end it at all.
        fun changes(name: Class<*>) = context.packageManager.getActivityInfo(android.content.ComponentName(context, name), 0).configChanges
        assertEquals(changes(MainActivity::class.java), changes(SiteCredentialAuth::class.java) and changes(MainActivity::class.java))
    }

    private fun answerOf(window: org.robolectric.android.controller.ActivityController<SiteCredentialAuth>, meanwhile: () -> Unit): PasskeyFailure? {
        val answer = java.util.concurrent.FutureTask { window.get().confirmOwner() }
        Thread(answer).start()
        repeat(500) {
            org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
            if (it == 20) meanwhile()
            if (answer.isDone) return answer.get()
            Thread.sleep(10)
        }
        throw AssertionError("the thread that saves waits forever")
    }

    @Test fun theThreadThatSavesGetsAnAnswerInTheEnd() {
        val window = Robolectric.buildActivity(SiteCredentialAuth::class.java).create()
        FillMemory.clear()
        assertNull(answerOf(window) {})
        assertTrue(FillMemory.isAuthorized("one"))
        FillMemory.clear()
        // Now Android has to ask, and ends the window before anybody answers.
        FakeKeys.locked = true
        assertEquals(PasskeyFailure.BIOMETRIC_CANCELLED, answerOf(window) { window.destroy() })
        assertEquals(PasskeyFailure.BIOMETRIC_CANCELLED, answerOf(window) {})
        assertFalse(FillMemory.isAuthorized("one"))
    }

    @Test fun theWordOfAndroidAloneConfirmsNobody() {
        val activity = Robolectric.buildActivity(SiteCredentialAuth::class.java).create().get()
        val unlock = FillUnlock(activity, SealedVault("one", "v", "{}", name, "{}"), object : UnlockUse {
            override fun confirmed() = throw AssertionError("nobody was checked")
            override fun opened(core: VaultCore, begun: Long) = throw AssertionError("opened")
            override fun locked() = throw AssertionError("locked")
            override fun cancelled() = throw AssertionError("cancelled")
        })
        unlock.start(key())
        repeat(500) {
            org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
            if (org.robolectric.shadows.ShadowAlertDialog.getLatestAlertDialog()?.isShowing == true) return unlock.stop()
            Thread.sleep(10)
        }
        throw AssertionError("HirzPass does not ask by itself")
    }

    @Test fun withoutTheVaultItWaitsAsBefore() {
        val save = PasskeySave(context, vault, SaveGate()) { throw AssertionError("asked") }
        assertEquals(PasskeyFailure.SAVE_FAILED, assertThrows(CredentialFailure::class.java) { save.save("one", account, null) }.reason)
        assertFalse(NativeVault.isWaiting(context, "one"))
        FillMemory.authorize(context)
        PasskeySave(context, vault, SaveGate()) { throw AssertionError("asked") }.save("one", account, null)
        assertTrue(NativeVault.isWaiting(context, "one"))
        assertFalse(VaultDatabase.of(context).file.exists())
    }

    private fun row(vararg columns: Any) = JSONArray(columns.toList())

    /** The Master Password alone must be enough to see it in the app. */
    @Test fun theAppAsksForNothingThatIsInTheVaultAlready() {
        val none = JSONObject.NULL
        val database = VaultDatabase.of(context)
        val token = database.open(this, true).getString("token")
        database.stage(token, JSONArray().put(row("vaults", row("one"), row("one", none, none, none, "{}"))))
        database.finishMove(token, JSONObject().put("vaults", 1).put("records", 0).put("outbox", 0))
        val stored = vault.savePasskey("one", account)
        assertThrows(android.security.keystore.UserNotAuthenticatedException::class.java) { vault.pending("one") }
        database.add("one", stored, "{}", { true }) {}
        assertEquals(0, vault.pending("one").length())
        assertTrue("the open app loads its rows again", NativeVault.isWaiting(context, "one"))

        val outside = vault.savePasskey("one", account)
        assertThrows(android.security.keystore.UserNotAuthenticatedException::class.java) { vault.pending("one") }
        FillMemory.authorize(context)
        assertEquals(listOf(outside), vault.pending("one").objects().map { it.getString("recordId") })
        // A database that cannot be read says nothing, so the page looks by itself.
        database.close()
        assertTrue(database.file.delete())
        assertEquals(setOf(stored, outside), vault.pending("one").objects().map { it.getString("recordId") }.toSet())
        database.leave(this)
    }

    private val name = "0".repeat(32)
    private fun key() = PasskeyTap.Key(name, Cipher.getInstance("AES/GCM/NoPadding"))

    @Test fun thePreparedKeyIsGivenOnceAndNotForLong() {
        val key = key()
        PasskeyTap.put("a", key)
        assertNull(PasskeyTap.take("b"))
        assertNull(PasskeyTap.take(null))
        assertSame(key, PasskeyTap.take("a"))
        assertNull(PasskeyTap.take("a"))
        PasskeyTap.put("a", key())
        PasskeyTap.put("b", key)
        assertNull("only the latest question counts", PasskeyTap.take("a"))
        assertSame(key, PasskeyTap.take("b"))
        PasskeyTap.put("a", key)
        ShadowSystemClock.advanceBy(Duration.ofMinutes(5))
        assertNull(PasskeyTap.take("a"))
    }

    /** One wasted fingerprint is enough: after that HirzPass asks by itself, until Android is updated. */
    @Test fun anAndroidThatDoesNotOpenTheKeyIsRemembered() {
        context.getSharedPreferences("device-unlock", 0).edit().putString("hirz.unlock.v2.$name", "A".repeat(80)).commit()
        val secret = javax.crypto.KeyGenerator.getInstance("AES").generateKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, secret, javax.crypto.spec.GCMParameterSpec(128, ByteArray(12))) }
        assertThrows(GeneralSecurityException::class.java) { PasskeyTap.Key(name, cipher).open(context) }
        assertEquals(android.os.Build.FINGERPRINT, tap.getString("refused", null))
    }

    @Test fun withoutAFingerprintForTheVaultAndroidAsksForNone() {
        val manager = org.robolectric.shadow.api.Shadow.extract<org.robolectric.shadows.ShadowBiometricManager>(
            context.getSystemService(android.hardware.biometrics.BiometricManager::class.java))
        manager.setCanAuthenticate(true)
        manager.setAuthenticatorType(android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG)
        assertNull(PasskeyTap.prompt(context, SealedVault("one", "v", "{}", null, null), "t"))
        assertNull(PasskeyTap.prompt(context, SealedVault("one", "v", "{}", name, "{}"), "t")) // The key is gone.
        assertNull(PasskeyTap.take("t"))
    }
}
