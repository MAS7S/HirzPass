package app.hirz.vault

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.os.Looper
import android.view.View
import android.view.WindowManager
import android.widget.EditText
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog

/** The rules around the vault that autofill opens. FillVaultChecks opens a real one, which needs the native library. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FillUnlockTest {
    private val context: Context = RuntimeEnvironment.getApplication()

    @Test fun withoutTheLibraryAutofillKeepsToTheCopy() {
        assertNull(FillVault.find(context, "one"))
        assertFalse(FillVault.isOpen("one"))
        assertNull(FillVault.login(context, "one", "id"))
        FillVault.lock()
    }

    @Test fun aPasswordHasTheBytesOfTheWebApp() {
        for (text in listOf("", "Ab1 ", "كلمة مرور 😀", "e\u0301")) assertArrayEquals(text, text.toByteArray(), text.utf8())
        // TextEncoder writes U+FFFD for half of a pair.
        assertArrayEquals("a\uFFFDb".toByteArray(), "a\uD83Db".utf8())
    }

    /** The numbers of web/src/crypto/attempts.js. */
    @Test fun wrongPasswordsWaitAsInTheApp() {
        var now = 1_000_000L
        val prefs = context.getSharedPreferences(VaultAttempts.NAME, Context.MODE_PRIVATE)
        val attempts = VaultAttempts(prefs) { now }
        for (delay in listOf(0, 0, 1, 2, 4, 8, 16, 32, 60, 60, 60).map { it * 1000L }) {
            assertFalse(attempts.mustWait("a"))
            attempts.failed("a")
            assertEquals(delay > 0, attempts.mustWait("a"))
            assertFalse(attempts.mustWait("b"))
            if (delay == 0L) continue
            now += delay - 1
            // Another start of the app does not help.
            assertTrue(VaultAttempts(prefs) { now }.mustWait("a"))
            now += 1
        }
        attempts.failed("a")
        now -= 3_600_000 // A clock that was set back must not lock anyone out for longer than a minute.
        assertFalse(attempts.mustWait("a"))
        attempts.succeeded("a")
        assertTrue(prefs.all.isEmpty())
    }

    @Test fun guessesFromSeveralWindowsWaitForEachOther() {
        val attempts = List(6) { VaultAttempts(context.getSharedPreferences(VaultAttempts.NAME, Context.MODE_PRIVATE)) { 1_000_000 } }
        repeat(2) { attempts[0].failed("a") }
        val checked = AtomicInteger()
        val early = AtomicInteger()
        attempts.map {
            thread {
                try {
                    it.attempt("a") { checked.incrementAndGet(); Thread.sleep(50); throw VaultCoreException(VaultAttempts.WRONG) }
                } catch (_: VaultAttempts.TooEarly) { early.incrementAndGet() } catch (_: VaultCoreException) { }
            }
        }.forEach(Thread::join)
        assertEquals(listOf(1, 5), listOf(checked.get(), early.get()))
        // Only a wrong password counts.
        assertThrows(VaultCoreException::class.java) { attempts[0].attempt("b") { throw VaultCoreException("vault is locked") } }
        assertEquals("open", attempts[0].attempt("b") { "open" })
        assertFalse(attempts[0].mustWait("b"))
    }

    private fun vault(passkey: JSONObject?) = sealedVault("one", JSONArray(listOf("one", JSONObject.NULL, JSONObject.NULL, JSONObject.NULL,
        JSONObject().put("header", JSONObject().put("vaultId", "v").put("version", 1)).put("passkey", passkey).toString())))

    @Test fun onlyTheKeyBehindTheFingerprintCounts() {
        val key = JSONObject().put("credentialId", "c").put("native", true).put("method", "android-keystore-per-use").put("envelope", JSONObject().put("nonce", "n"))
        assertEquals("c", vault(key).deviceKey)
        assertEquals("n", JSONObject(vault(key).deviceEnvelope!!).getString("nonce"))
        assertEquals("v", vault(null).vaultId)
        for (other in listOf(null, JSONObject(key.toString()).put("method", "android-keystore"), JSONObject(key.toString()).put("native", false)))
            assertNull(vault(other).deviceKey)
        assertNull(vault(JSONObject(key.toString()).apply { remove("credentialId") }).deviceKey)
        assertNull(vault(JSONObject(key.toString()).apply { remove("envelope") }).deviceEnvelope)
    }

    @Test fun withoutAFingerprintItAsksForTheMasterPasswordAndKeepsNothingTyped() {
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        val unlock = FillUnlock(controller.get(), vault(null)) { throw AssertionError("opened without the library") }
        unlock.start()
        val dialog = ShadowAlertDialog.getLatestAlertDialog()
        assertTrue(dialog.window!!.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
        val button = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
        val field = dialog.window!!.decorView.let { root -> ArrayList<View>().also { root.addFocusables(it, View.FOCUS_DOWN) } }
            .filterIsInstance<EditText>().single()
        field.setText("made-up")
        button.performClick()
        assertEquals("", field.text.toString())
        assertFalse(button.isEnabled)
        for (i in 0 until 100) { shadowOf(Looper.getMainLooper()).idle(); if (button.isEnabled) break; Thread.sleep(20) }
        assertTrue(button.isEnabled)
        // A problem of the phone is not a wrong password.
        assertTrue(context.getSharedPreferences(VaultAttempts.NAME, Context.MODE_PRIVATE).all.isEmpty())
        dialog.cancel()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(controller.get().isFinishing)
        unlock.stop()
    }

    @Test fun aListOfNamesSaysWhichRowsAreStillSealed() {
        val index = JSONArray().put(JSONObject().put("id", "a").put("title", "t").put("login", "u").put("hosts", JSONArray().put("example.test")))
            .put(JSONObject().put("id", "b").put("title", "p").put("siteKey", JSONObject().put("rp", "example.test")))
        val (login, passkey) = sealedRows(index).objects()
        assertEquals("""{"id":"a","title":"t","username":"u","sealed":true}""", login.toString())
        assertEquals("example.test", passkey.getJSONObject("siteKey").getString("rp"))
        val ranks = mapOf("a" to 1, "b" to 1)
        assertEquals("a", rankedKeyboardAccounts(listOf(passkey, login), ranks, setOf("b")).first().getString("id"))
        // Without the vault nothing can be completed, and a row must never look like a login without a password.
        assertNull(FillVault.complete(context, "one", login))
    }

    @Test fun onlyLoginsThatTheAppWouldFillAreOpened() {
        fun login(text: String) = fillableLogin("id", text.toByteArray())
        assertEquals("p", login("""{"title":"t","username":"u","password":"p"}""")!!.getString("password"))
        assertEquals("", login("""{"title":"t","password":5}""")!!.getString("password"))
        for (text in listOf("""{"type":"card","title":"t"}""", """{"type":"password","title":"t","trashed":true}""", "no JSON"))
            assertNull(text, login(text))
        fun row(envelope: Any?, conflict: Any?) = JSONArray(listOf("one", "id", 1, envelope ?: JSONObject.NULL, JSONObject.NULL, conflict ?: JSONObject.NULL, JSONObject.NULL))
        assertEquals("{}", fillableEnvelope(row("{}", null)))
        assertNull(fillableEnvelope(row("{}", "{}")))
        assertNull(fillableEnvelope(row(null, null)))
    }
}
