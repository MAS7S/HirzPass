package app.hirz.vault

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class FillVaultTest : FillVaultChecks() {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    override val context: Context = instrumentation.targetContext
    override val fixture by lazy { instrumentation.context.assets.open("native-core-web.json").bufferedReader().use { it.readText() } }

    private fun <T : Any> waitFor(what: String, find: () -> T?): T {
        repeat(300) { find()?.let { found -> return found }; Thread.sleep(100) }
        throw AssertionError("not on the screen: $what")
    }

    private fun node(matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        fun search(node: AccessibilityNodeInfo): AccessibilityNodeInfo? =
            if (matches(node)) node else (0 until node.childCount).firstNotNullOfOrNull { at -> node.getChild(at)?.let(::search) }
        return instrumentation.uiAutomation.rootInActiveWindow?.let(::search)
    }

    private fun text(id: Int) = node { it.text?.toString().equals(context.getString(id), ignoreCase = true) }

    private fun answer(password: String) {
        val field = waitFor("the field") { node { it.isPassword && it.isEditable && it.isEnabled } }
        assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,
            Bundle().apply { putCharSequence(ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, password) }))
        assertTrue(waitFor("the button") { text(R.string.fill_master_open)?.takeIf { it.isEnabled } }.performAction(AccessibilityNodeInfo.ACTION_CLICK))
    }

    private fun press(key: String) = ParcelFileDescriptor.AutoCloseInputStream(
        instrumentation.uiAutomation.executeShellCommand("input keyevent $key")).use { it.readBytes() }

    @Test fun theScreenThatTurnsOffLocksIt() {
        open()
        try {
            press("KEYCODE_SLEEP")
            waitFor("the lock") { true.takeIf { !FillVault.isOpen("one") } }
            val begun = FillVault.begin()
            assertFalse(FillVault.open(context, "one", byDevice(), begun))
        } finally {
            press("KEYCODE_WAKEUP")
            press("KEYCODE_MENU") // Takes the lock screen away.
            waitFor("the screen") { true.takeIf { FillMemory.interactive(context) } }
        }
    }

    /** An old suggestion can still name the vault that was active before. */
    @Test fun aWindowForAnotherVaultOpensNothing() {
        copy.edit().putString("profile", "two").commit()
        val screen = Intent(context, AutofillAuthActivity::class.java).putExtra("profile", "one")
        ActivityScenario.launch<AutofillAuthActivity>(screen).use { assertEquals(Lifecycle.State.DESTROYED, it.state) }
        assertFalse(FillVault.isOpen("one"))
    }

    private fun openForTheKeyboard(profile: String = "one", meanwhile: () -> Unit) {
        copy.edit().putString("profile", "one").commit()
        KeyboardUnlock.token = "request"
        KeyboardUnlock.approved = false
        try {
            val screen = Intent(context, KeyboardUnlockActivity::class.java).putExtra("token", "request").putExtra("profile", "one")
            ActivityScenario.launch<KeyboardUnlockActivity>(screen).use {
                waitFor("the field") { node { it.isPassword && it.isEditable && it.isEnabled } }
                meanwhile()
                copy.edit().putString("profile", profile).commit()
                answer(masterPassword)
                waitFor("the end of the window") { true.takeIf { _ -> it.state == Lifecycle.State.DESTROYED } }
            }
        } finally {
            KeyboardUnlock.clear()
        }
    }

    /** The HirzPass keyboard has no letters. Whoever types the password uses another one, and Android ends ours. */
    @Test fun theMasterPasswordAlsoCountsAfterTheKeyboardChanged() {
        openForTheKeyboard { KeyboardUnlock.clear() }
        assertTrue(FillVault.isOpen("one"))
        FillVault.rows(context, NativeVault(context)) // What our keyboard asks when it is back. It fails when the vault is locked.
        FillVault.lock()
        openForTheKeyboard {}
        assertTrue(FillVault.isOpen("one"))
        FillVault.lock()
        openForTheKeyboard("two") { KeyboardUnlock.clear() }
        assertFalse(FillVault.isOpen("one"))
    }

    /** The phone of this test has no fingerprint, so the window must ask for the master password. */
    @Test fun theWindowOpensTheVaultWithTheMasterPassword() {
        val attempts = context.getSharedPreferences(VaultAttempts.NAME, Context.MODE_PRIVATE)
        val screen = Intent(context, AutofillAuthActivity::class.java).putExtra("profile", "one")
        copy.edit().putString("profile", "one").commit()
        try {
            ActivityScenario.launch<AutofillAuthActivity>(screen).use {
                answer("wrong")
                waitFor("the refusal") { text(R.string.fill_master_wrong) }
                assertFalse(FillVault.isOpen("one"))
                assertEquals(1, attempts.all.filterKeys { it.endsWith(".failures") }.values.single())
                answer(masterPassword)
                waitFor("the list") { text(R.string.autofill_search) }
                assertTrue(FillVault.isOpen("one"))
                assertTrue(attempts.all.isEmpty())
            }
        } finally {
            attempts.edit().clear().commit()
        }
    }
}
