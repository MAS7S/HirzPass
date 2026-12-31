package app.hirz.vault

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE
import android.view.autofill.AutofillManager
import android.widget.EditText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.security.KeyStore
import javax.crypto.SecretKey
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** The real autofill of Android with HirzPass as its service: one tap on the account, the master password, and the fields are filled. */
@RunWith(AndroidJUnit4::class)
class AutofillFlowTest : SealedVaultChecks() {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val screen = instrumentation.uiAutomation
    override val context: Context = instrumentation.targetContext
    override val fixture by lazy { instrumentation.context.assets.open("native-core-web.json").bufferedReader().use { it.readText() } }
    private val title = "Tapped account"

    private fun shell(command: String) =
        ParcelFileDescriptor.AutoCloseInputStream(screen.executeShellCommand(command)).use { it.readBytes().decodeToString() }

    private fun nodes(): List<AccessibilityNodeInfo> {
        fun all(node: AccessibilityNodeInfo): List<AccessibilityNodeInfo> =
            listOf(node) + (0 until node.childCount).mapNotNull(node::getChild).flatMap(::all)
        return screen.windows.mapNotNull { it.root }.flatMap(::all)
    }

    private fun <T : Any> waitFor(what: String, find: () -> T?): T {
        repeat(150) { find()?.let { found -> return found }; Thread.sleep(100) }
        throw AssertionError("$what never came. Requests: ${FillDiagnostics.snapshot()} Windows: ${screen.windows.map { it.title }}\n" +
            nodes().mapNotNull { it.text }.joinToString(" | "))
    }

    /** The index of names, as the app writes it. The key of the copy next to it would need a screen lock. */
    private fun index(rows: JSONArray) {
        NativeVault::class.java.getDeclaredMethod("ensureIndexKey").apply { isAccessible = true }.invoke(NativeVault(context))
        val key = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.getKey("hirz.fill.index.v1", null)
        val seal = NativeVault.Companion::class.java.declaredMethods.single { it.name == "sealWithKey" }.apply { isAccessible = true }
        copy.edit().putString("profile", "one").putString("keys", seal.invoke(NativeVault.Companion, key as SecretKey, rows) as String).commit()
    }

    @Before fun chooseHirzPass() {
        screen.serviceInfo = screen.serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
            AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS }
        // This keyboard has no place for suggestions, so Android shows them in a list.
        useKeyboard(ComponentName(context, HirzKeyboardService::class.java).flattenToShortString(), ::shell)
        shell("settings put secure autofill_service ${ComponentName(context, HirzAutofillService::class.java).flattenToString()}")
        waitFor("the autofill service") {
            true.takeIf { context.getSystemService(AutofillManager::class.java).hasEnabledAutofillServices() }
        }
    }

    @After fun chooseNothing() {
        shell("settings delete secure autofill_service")
        shell("ime reset")
    }

    @Test fun oneTapAndTheMasterPasswordFillTheFields() {
        index(JSONArray().put(JSONObject().put("id", id).put("title", title).put("pkg", context.packageName)
            .put("signature", context.signer(context.packageName))))
        // The copy next to the vault can be open, for example after a passkey. It must not take the place of the locked vault.
        FillMemory.authorize(context, "one")
        assertTrue(FillMemory.put(context, "one", JSONArray().put(JSONObject().put("id", id).put("title", title).put("username", "old")
            .put("password", "old")), FillMemory.requireAuthorization("one")))
        val opened = instrumentation.startActivitySync(Intent(context, AutofillTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            val layout = opened.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as ViewGroup
            val fields = (0 until layout.childCount).map { layout.getChildAt(it) as EditText }
            waitFor("the window") { true.takeIf { opened.hasWindowFocus() } }
            instrumentation.runOnMainSync { fields[0].requestFocus() }
            waitFor("the search after the account") {
                nodes().mapNotNull { it.text?.toString() }.takeIf { title in it && context.getString(R.string.autofill_search) in it }
            }
            assertFalse(FillVault.isOpen("one"))
            // Once: another tap would hide that the first one did nothing.
            Thread.sleep(1000)
            val place = Rect().apply(waitFor("the account") { nodes().firstOrNull { it.text?.toString() == title } }::getBoundsInScreen)
            shell("input tap ${place.centerX()} ${place.centerY()}")
            val field = waitFor("the master password") {
                nodes().firstOrNull { it.isPassword && it.isEditable && it.isEnabled && it.hintText?.toString() == context.getString(R.string.fill_master) }
            }
            assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,
                Bundle().apply { putCharSequence(ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, masterPassword) }))
            // The HirzPass keyboard has a button with the same name, so this one goes by its place in the dialog.
            assertTrue(waitFor("the button") { nodes().firstOrNull { it.isEnabled && it.viewIdResourceName == "android:id/button1" } }
                .performAction(AccessibilityNodeInfo.ACTION_CLICK))
            val login = JSONObject(login.getString("text"))
            val expected = listOf(login.getString("username"), login.getString("password"))
            fun typed(): List<String> {
                var texts = emptyList<String>()
                instrumentation.runOnMainSync { texts = fields.map { it.text.toString() } }
                return texts
            }
            waitFor("the login in the fields") { true.takeIf { typed() == expected } }
            assertEquals(expected, typed())
        } finally {
            instrumentation.runOnMainSync(opened::finish)
        }
    }

    /** What Android sends for a long press and then Autofill. */
    @Test fun aFieldThatSaysNothingGetsTheSearchWhenTheOwnerAsks() {
        index(JSONArray())
        val opened = instrumentation.startActivitySync(Intent(context, AutofillTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            lateinit var field: EditText
            instrumentation.runOnMainSync {
                field = EditText(opened).apply { inputType = android.text.InputType.TYPE_CLASS_TEXT }
                opened.setContentView(android.widget.LinearLayout(opened).apply { addView(field, 500, 200) })
            }
            waitFor("the window") { true.takeIf { opened.hasWindowFocus() } }
            instrumentation.runOnMainSync { field.requestFocus() }
            fun searchShown() = nodes().any { it.text?.toString() == context.getString(R.string.autofill_search) }
            Thread.sleep(2000)
            assertFalse("nothing by itself", searchShown())
            instrumentation.runOnMainSync { opened.getSystemService(AutofillManager::class.java).requestAutofill(field) }
            waitFor("the search") { true.takeIf { searchShown() } }
        } finally {
            instrumentation.runOnMainSync(opened::finish)
        }
    }
}
