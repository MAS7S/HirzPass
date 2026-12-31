package app.hirz.vault

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.UiAutomation
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.os.ParcelFileDescriptor
import android.text.InputType
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.EditorInfo
import android.webkit.WebView
import android.widget.TextView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** The detection of websites with the real Chrome of the emulator. It needs no network: the address bar shows the address anyway. */
@RunWith(AndroidJUnit4::class)
class LoginDetectionTest {
    private val chrome = "com.android.chrome"
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    // Without this flag, Android stops every accessibility service while a test runs.
    private val screen = instrumentation.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
    private val detection = ComponentName(context, LoginFocusService::class.java).flattenToString()
    private val keyboard = ComponentName(context, HirzKeyboardService::class.java).flattenToShortString()

    private fun shell(script: String): String {
        val (output, input) = screen.executeShellCommandRw("sh")
        ParcelFileDescriptor.AutoCloseOutputStream(input).use { it.write(script.toByteArray()) }
        return ParcelFileDescriptor.AutoCloseInputStream(output).use { it.readBytes().decodeToString() }
    }

    private fun onScreen() = screen.windows.mapNotNull { it.root }.joinToString("\n") { root ->
        val seen = mutableListOf<String>()
        fun list(node: AccessibilityNodeInfo) {
            if (node.text != null || node.contentDescription != null) seen += "${node.viewIdResourceName} ${node.text} ${node.contentDescription}"
            for (i in 0 until node.childCount) node.getChild(i)?.let(::list)
        }
        list(root)
        "${root.packageName}: ${seen.take(12)}"
    }

    private fun <T : Any> waitFor(what: String, find: () -> T?): T {
        repeat(300) { find()?.let { found -> return found }; Thread.sleep(100) }
        throw AssertionError("$what never came. On the screen:\n${onScreen()}")
    }

    private fun node(matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        fun search(node: AccessibilityNodeInfo): AccessibilityNodeInfo? =
            if (matches(node)) node else (0 until node.childCount).firstNotNullOfOrNull { at -> node.getChild(at)?.let(::search) }
        return screen.windows.firstNotNullOfOrNull { window -> window.root?.let(::search) }
    }

    private fun hasText(node: AccessibilityNodeInfo): Boolean = (0 until node.childCount).any { at ->
        node.getChild(at)?.let { !it.text.isNullOrBlank() || hasText(it) } == true
    }

    private fun detect(on: Boolean) {
        shell(if (on) "settings put secure enabled_accessibility_services $detection; settings put secure accessibility_enabled 1"
            else "settings delete secure enabled_accessibility_services")
        waitFor("the detection ($on)") { true.takeIf { LoginDetectionSettings.running() == on } }
    }

    private fun open(address: String) = shell("am start -a android.intent.action.VIEW -d $address $chrome")

    @Before fun startChrome() {
        assertTrue("Chrome is signed by ${context.signer(chrome)}", isVerifiedBrowser(chrome, context.signer(chrome)))
        screen.serviceInfo = screen.serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS }
        // Without the permission, Chrome soon asks for it in a window over the address bar.
        shell("pm grant $chrome android.permission.POST_NOTIFICATIONS")
        shell("am set-debug-app --persistent $chrome; echo 'chrome --disable-fre --no-first-run --no-default-browser-check' > /data/local/tmp/chrome-command-line; am force-stop $chrome")
    }

    @After fun cleanUp() {
        shell("settings delete secure enabled_accessibility_services; ime reset; am force-stop $chrome; am clear-debug-app; rm -f /data/local/tmp/chrome-command-line")
    }

    @Test fun readsTheWebsiteOfChrome() {
        detect(true)
        open("https://example.com/login")
        assertEquals("example.com", waitFor("the website") { LoginFocusService.active?.browserHost(chrome) })
        open("https://other.example/")
        waitFor("the next website") { true.takeIf { LoginFocusService.active?.browserHost(chrome) == "other.example" } }
        assertNull(LoginFocusService.active?.browserHost("com.chrome.beta"))
    }

    @Test fun turningTheAutomaticSwitchingOffKeepsTheDetection() {
        try {
            detect(true)
            KeyboardSwitch.setAutomatic(context, false)
            open("https://example.com/")
            waitFor("the website") { true.takeIf { LoginFocusService.active?.browserHost(chrome) == "example.com" } }
            detect(false)
            detect(true)
            waitFor("the website after a new start") { true.takeIf { LoginFocusService.active?.browserHost(chrome) == "example.com" } }
        } finally { KeyboardSwitch.setAutomatic(context, true) }
    }

    /** The autofill list of Android takes the focus from the browser in the same way. */
    @Test fun aWindowOnTopDoesNotHideTheWebsite() {
        detect(true)
        open("https://example.com/")
        val service = LoginFocusService.active!!
        val page = waitFor("the website") { service.readPage(chrome).takeIf { it.host == "example.com" && it.window != null } }
        val windows = service.getSystemService(WindowManager::class.java)
        val list = TextView(service).apply { text = "List"; isFocusable = true }
        try {
            instrumentation.runOnMainSync {
                windows.addView(list, WindowManager.LayoutParams(400, 200, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM, PixelFormat.OPAQUE))
            }
            waitFor("the focus of the list") {
                service.windows.filter { it.isFocused }.map { it.root }.singleOrNull()?.takeIf { it.packageName == context.packageName }
            }
            assertEquals(page, service.readPage(chrome))
        } finally {
            instrumentation.runOnMainSync { if (list.isAttachedToWindow) windows.removeViewImmediate(list) }
        }
    }

    @Test fun theKeyboardSaysThatTheDetectionIsOff() {
        useKeyboard(keyboard, ::shell)
        open("https://example.com/")
        val message = context.getString(R.string.keyboard_detection_off)
        // Chrome takes the focus out of the address bar when a page arrives, and the keyboard goes with it. Without a network,
        // the page is the message of Chrome about that.
        waitFor("the page") { node { isWebContent(it) }?.takeIf(::hasText) }
        waitFor("the address bar") { node { it.viewIdResourceName == "$chrome:id/url_bar" && it.isVisibleToUser } }
            .performAction(AccessibilityNodeInfo.ACTION_CLICK)
        waitFor("the message") { node { it.text?.toString() == message } }
        detect(true)
        waitFor("the keyboard without the message") { true.takeIf { node { it.text?.toString() == message } == null && node { it.text?.toString() == "Pass" } != null } }
        // Which window has the focus decides which website counts, also while this keyboard is open.
        val service = LoginFocusService.active!!
        waitFor("the focus of Chrome") {
            val focused = service.windows.filter { it.isFocused }.map { it.root }
            focused.singleOrNull()?.takeIf { it.packageName == chrome && it.windowId == service.rootInActiveWindow?.windowId }
        }
        detect(false)
        waitFor("the message again") { node { it.text?.toString() == message } }
    }

    /** What the keyboard goes by inside an app: the kind of field that a WebView names, and the detection for the kinds that say nothing. */
    @Test fun aWebPageInsideAnAppIsRecognized() {
        detect(true)
        val opened = instrumentation.startActivitySync(Intent(context, AutofillTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            val layout = opened.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as ViewGroup
            lateinit var web: WebView
            instrumentation.runOnMainSync {
                web = WebView(opened)
                web.settings.javaScriptEnabled = true
                layout.addView(web, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 800))
                web.loadDataWithBaseURL("https://login.example/", listOf("text", "email", "password", "url", "tel", "number").joinToString("") {
                    "<p><input id=$it type=$it></p>"
                }, "text/html", "utf-8", null)
            }
            waitFor("the window") { true.takeIf { opened.hasWindowFocus() } }
            fun kind(): Int {
                val editor = EditorInfo()
                instrumentation.runOnMainSync { web.onCreateInputConnection(editor) }
                return editor.inputType
            }
            val service = LoginFocusService.active!!
            val text = InputType.TYPE_CLASS_TEXT
            for ((field, expected) in mapOf("text" to (text or InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT),
                "email" to (text or InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS), "password" to (text or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD),
                "url" to (text or InputType.TYPE_TEXT_VARIATION_URI), "tel" to InputType.TYPE_CLASS_PHONE, "number" to InputType.TYPE_CLASS_NUMBER)) {
                waitFor("the $field field") {
                    instrumentation.runOnMainSync { web.requestFocus(); web.evaluateJavascript("document.getElementById('$field')?.focus()", null) }
                    true.takeIf { kind() and (InputType.TYPE_MASK_CLASS or InputType.TYPE_MASK_VARIATION) == expected }
                }
                assertEquals(field, field !in listOf("tel", "number"), webInput(expected))
                waitFor("the page around the $field field") { true.takeIf { service.inWebPage(context.packageName) == true } }
            }
            instrumentation.runOnMainSync { layout.getChildAt(0).requestFocus() }
            waitFor("the field of the app itself") { true.takeIf { service.inWebPage(context.packageName) == false } }
        } finally { instrumentation.runOnMainSync(opened::finish) }
    }
}
