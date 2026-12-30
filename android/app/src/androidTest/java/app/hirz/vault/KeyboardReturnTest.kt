package app.hirz.vault

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.ParcelFileDescriptor
import android.view.ViewGroup
import android.view.accessibility.AccessibilityWindowInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith

/** The real keyboard, over a field that keeps the focus while the window that unlocks opens and closes. */
@RunWith(AndroidJUnit4::class)
class KeyboardReturnTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val screen = instrumentation.uiAutomation
    private val keyboard = ComponentName(context, HirzKeyboardService::class.java).flattenToShortString()
    private var app: Activity? = null

    private fun shell(command: String) =
        ParcelFileDescriptor.AutoCloseInputStream(screen.executeShellCommand(command)).use { it.readBytes().decodeToString() }

    private fun shown() = screen.windows.any { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }

    private fun waitFor(what: String, check: () -> Boolean) {
        repeat(150) { if (check()) return; Thread.sleep(100) }
        throw AssertionError("$what never came")
    }

    @After fun cleanUp() {
        app?.let { instrumentation.runOnMainSync(it::finish) }
        shell("ime reset")
    }

    @Test fun theKeyboardIsBackAfterTheUnlockWindowCloses() {
        screen.serviceInfo = screen.serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS }
        shell("ime enable $keyboard")
        shell("ime set $keyboard")
        val opened = instrumentation.startActivitySync(Intent(context, AutofillTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        app = opened
        val field = (opened.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as ViewGroup).getChildAt(1) as EditText
        val input = context.getSystemService(InputMethodManager::class.java)
        waitFor("the focus") { opened.hasWindowFocus() }
        instrumentation.runOnMainSync { field.requestFocus() }
        waitFor("the keyboard") { instrumentation.runOnMainSync { input.showSoftInput(field, 0) }; shown() }
        // Android can bring the keyboard back by itself, but need not. Hidden before, it does not.
        instrumentation.runOnMainSync { input.hideSoftInputFromWindow(field.windowToken, 0) }
        waitFor("the field without the keyboard") { !shown() }
        Thread.sleep(1500)
        assertFalse(shown())
        // Without a vault and a screen lock, this window closes at once.
        context.startActivity(Intent(context, KeyboardUnlockActivity::class.java).putExtra("token", "test")
            .putExtra("pkg", context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        waitFor("the keyboard after unlocking") { opened.hasWindowFocus() && field.hasFocus() && shown() }
    }
}
