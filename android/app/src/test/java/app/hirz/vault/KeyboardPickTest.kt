package app.hirz.vault

import android.accessibilityservice.AccessibilityService
import android.content.pm.PackageInfo
import android.content.pm.Signature
import android.content.pm.SigningInfo
import android.inputmethodservice.InputMethodService
import android.os.Looper
import android.text.InputType
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import java.security.Security
import java.time.Duration
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The real keyboard with made-up accounts, from the pick in its search to what arrives in the page. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], shadows = [SearchableNode::class, KeptWindow::class])
class KeyboardPickTest {
    private val chrome = "com.android.chrome"
    private val context = RuntimeEnvironment.getApplication()
    private val detection by lazy { Robolectric.buildService(TestedDetection::class.java).get() }
    private val keyboard by lazy { Robolectric.buildService(HirzKeyboardService::class.java).create().get() }
    private val typed = mutableListOf<String>()

    private fun set(type: Class<*>, name: String, on: Any?, value: Any?) =
        type.getDeclaredField(name).apply { isAccessible = true }.set(on, value)
    private fun get(name: String): Any? = HirzKeyboardService::class.java.getDeclaredField(name).apply { isAccessible = true }.get(keyboard)
    private fun call(name: String, vararg values: Any?) =
        HirzKeyboardService::class.java.declaredMethods.single { it.name == name && it.parameterCount == values.size }
            .apply { isAccessible = true }.invoke(keyboard, *values)

    private fun account(id: String, host: String, more: JSONObject.() -> Unit = {}) = JSONObject().put("id", id).put("title", id)
        .put("username", "$id-name").put("password", "$id-secret").put("hosts", JSONArray().put(host)).apply(more)

    @Before fun unlockedVault() {
        newPhone()
        FakeKeys.entries.clear()
        FakeKeys.locked = false
        Security.addProvider(FakeKeys())
        shadowOf(context.packageManager).installPackage(PackageInfo().apply {
            packageName = chrome
            signingInfo = SigningInfo().also { shadowOf(it).setSignatures(arrayOf(Signature("0102"))) }
        })
        val accounts = JSONArray().put(account("github1", "github.com")).put(account("github2", "github.com")).put(account("router", "router.example"))
            .put(account("linked", "old.example") { put("pkg", chrome).put("signature", requireNotNull(context.signer(chrome))) })
        NativeVault(context).replace("one", accounts, accounts)
        FillMemory.authorize(context, "one")
        assertEquals(4, NativeVault(context).records().length())
        set(LoginFocusService::class.java, "active", null, detection)
        call("onCreateInputView")
        focus(password = false)
    }

    @After fun forget() {
        set(LoginFocusService::class.java, "active", null, null)
        LoginFocusService.onPageChanged = null
        KeyboardUnlock.onApproved = null
        KeyboardUnlock.onClosed = null
        SearchableNode.written.clear()
        AutofillDomains.forgetVault(context, "one")
        FillMemory.clear()
        context.getSharedPreferences(NativeVault.PREFS_NAME, 0).edit().clear().commit()
        VaultDatabase.of(context).forget(context)
        Security.removeProvider("AndroidKeyStore")
    }

    /** Both windows of Chrome have the same field, as on a phone. */
    private fun focus(password: Boolean) {
        val editor = EditorInfo().apply {
            packageName = chrome
            inputType = InputType.TYPE_CLASS_TEXT or
                if (password) InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD else InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT
        }
        set(InputMethodService::class.java, "mInputEditorInfo", keyboard, editor)
        set(InputMethodService::class.java, "mStartedInputConnection", keyboard, object : BaseInputConnection(View(context), false) {
            override fun commitText(text: CharSequence, at: Int): Boolean { typed += text.toString(); return true }
        })
    }

    private fun node(pkg: String, id: String?, text: String? = null, vararg children: AccessibilityNodeInfo) = AccessibilityNodeInfo.obtain().apply {
        packageName = pkg
        viewIdResourceName = id
        this.text = text
        className = "android.view.View"
        isVisibleToUser = true
        children.forEach { shadowOf(this).addChild(it) }
    }

    private fun page(address: String?) = node(chrome, null, null, node(chrome, "$chrome:id/url_bar", address),
        node(chrome, "page/user").apply { isEditable = true; isFocused = true }, node(chrome, "page/password").apply { isEditable = true; isPassword = true })

    /** The windows on the screen, of which the one at [use] has the focus. That can be a list over the window at [listOver]. */
    private fun show(vararg roots: AccessibilityNodeInfo, use: Int = 0, listOver: Int? = null) {
        val windows = roots.mapIndexed { at, root ->
            AccessibilityWindowInfo.obtain().also {
                shadowOf(it).apply { setId(at + 1); setActive(at == use); setFocused(at == use) }
                root.viewIdResourceName = "window:$at"
                shadowOf(it).setRoot(root)
            }
        }
        listOver?.let { shadowOf(windows[it]).addChild(windows[use]) }
        shadowOf(detection as AccessibilityService).setWindows(windows)
        shadowOf(detection as AccessibilityService).setRootInActiveWindow(roots[use])
        call("refreshVaultUi", keyboard.currentInputEditorInfo)
    }

    private fun header() = (get("selected") as JSONObject?)?.getString("id")

    private fun pick(id: String, password: Boolean = false) {
        val account = (get("accounts") as List<*>).map { it as JSONObject }.single { it.getString("id") == id }
        call("pick", account, get("target"), password)
    }

    private fun pass(milliseconds: Long = 3000) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(milliseconds))
    private fun searchCloses() { call("searchClosed"); pass() }
    private fun arrived() = SearchableNode.written + typed

    @Test fun thePickedAccountFillsBothFields() {
        show(page("github.com/login"))
        assertEquals("github1", header())
        pick("github2")
        searchCloses()
        assertEquals(listOf("user=github2-name", "password=github2-secret"), arrived())
        show(page("github.com/login"))
        assertEquals("github2", header())
    }

    @Test fun anAccountOfAnotherWebsiteFillsOnlyTheUserName() {
        show(page("github.com"))
        pick("router")
        searchCloses()
        assertEquals(listOf("user=router-name"), arrived())
    }

    @Test fun inASplitScreenOnlyTheWindowOfThePickIsFilled() {
        show(page("github.com"), page("auth.wikimedia.org"))
        assertEquals(null, header())
        pick("github2")
        searchCloses()
        assertEquals(listOf("user=github2-name"), arrived())
        show(page("github.com"), page("auth.wikimedia.org"), use = 1)
        assertEquals(null, header())
        for (field in listOf("username", "password", "all")) call("fill", field, null)
        pass()
        assertEquals(listOf("user=github2-name"), arrived())
    }

    @Test fun nothingIsFilledWhenThePageChangesAfterThePick() {
        for (other in listOf<() -> Unit>({ show(page("evil.example")) }, { show(page(null)) }, { show(page("http://github.com")) },
            { show(page("github.com"), page("auth.wikimedia.org"), use = 1) })) for (password in listOf(false, true)) {
            focus(password)
            show(page("github.com"))
            pick("github2", password)
            other()
            searchCloses()
            assertEquals(emptyList<String>(), arrived())
        }
    }

    /** The page changes in the moment between the check and the fill. */
    @Test fun aPickIsOnlyFilledIntoThePageThatWasChecked() {
        show(page("github.com"))
        pick("github2")
        val checked = HirzKeyboardService::class.java.declaredClasses.single { it.simpleName == "Picked" }.declaredConstructors.single { it.parameterCount == 2 }
            .apply { isAccessible = true }.newInstance("github2", BrowserPage("bank.example", "bank.example", 0))
        call("fill", "both", checked)
        pass()
        assertEquals(emptyList<String>(), arrived())
    }

    @Test fun anAccountPickedOnAPageWithoutAnAddressIsNotOfferedOnTheWebsiteBefore() {
        show(page("github.com"))
        show(page(null))
        pick("router")
        searchCloses()
        assertEquals(listOf("user=router-name"), arrived())
        show(page("github.com"))
        assertEquals("github1", header())
    }

    private fun split(use: Int, listOver: Int? = null) =
        show(page("github.com"), page("auth.wikimedia.org"), node("android", null), use = use, listOver = listOver)

    /** Android hangs its autofill list on the window that it belongs to. */
    @Test fun aPickUnderTheAutofillListStaysInItsWindow() {
        split(use = 2, listOver = 0)
        pick("github2")
        searchCloses()
        assertEquals(listOf("user=github2-name"), arrived())
        split(use = 2, listOver = 0)
        assertEquals("github2", header())
        for (use in listOf(1, 2)) {
            split(use, listOver = 1)
            assertEquals(null, header())
            for (field in listOf("username", "password", "all")) call("fill", field, null)
            pass()
        }
        assertEquals(listOf("user=github2-name"), arrived())
        pick("router")
        searchCloses()
        assertEquals(listOf("user=github2-name", "user=router-name"), arrived())
    }

    /** Nobody knows the window under this list. The field in use is still filled, and nothing is kept for later. */
    @Test fun aPickUnderAnUnknownListFillsOnlyTheFieldInUse() {
        for (before in listOf(0, 2)) for (password in listOf(false, true)) {
            typed.clear()
            focus(password)
            split(use = before)
            pick("github2", password)
            split(use = 2)
            searchCloses()
            assertEquals(listOf(if (password) "github2-secret" else "github2-name"), arrived())
            for (use in 0..2) {
                split(use)
                assertEquals(null, header())
                for (field in listOf("username", "password", "all")) call("fill", field, null)
                pass()
            }
            assertEquals(1, arrived().size)
        }
    }

    /** The other window has the same field, but another connection. Or its field comes too late to be the one of the pick. */
    @Test fun aPickUnderAnUnknownListDoesNotFollowTheOwner() {
        focus(password = true)
        split(use = 0)
        pick("github2", password = true)
        split(use = 2)
        call("searchClosed")
        pass(300)
        focus(password = true)
        pass()
        assertEquals(emptyList<String>(), arrived())
        split(use = 2)
        pick("github2", password = true)
        set(InputMethodService::class.java, "mStartedInputConnection", keyboard, null)
        call("searchClosed")
        pass(900)
        focus(password = true)
        pass()
        assertEquals(emptyList<String>(), arrived())
    }

    /** Later, the owner can already be in the other window. */
    @Test fun aPickUnderAnUnknownListIsNotFilledLater() {
        assertEquals(listOf(false, true, true, false), listOf(499L, 500, 800, 801).map { blindFill(BrowserPage("a.com", "a.com", 1), BrowserPage(null, null, null), it) })
        assertEquals(listOf(true, true, false), listOf(0L, 800, 801).map { blindFill(BrowserPage(null, null, null), BrowserPage(null, null, null), it) })
        assertEquals(false, blindFill(BrowserPage("a.com", "a.com", 1), BrowserPage("b.com", "b.com", 2), 500))
        assertEquals(false, blindFill(BrowserPage(null, null, 1), BrowserPage(null, null, 1), 500))
        for (off in listOf(null, BrowserPage.OFF)) assertEquals(false, blindFill(off, BrowserPage(null, null, null), 500))
    }

    /** Older versions could save a login for a browser that they did not know, as if it was an app. */
    @Test fun anAccountSavedForTheBrowserItselfMatchesNoWebsite() {
        show(page("evil.example"))
        assertEquals(null, header())
        show(page("github.com"))
        assertEquals("github1", header())
    }

    // Inside apps.

    private val app = "org.example.app"
    private val named = "com.whatsapp" // Known only by its package name.
    private val webText = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT
    private val webSecret = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
    private val appText = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
    private val appSecret = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD

    /** An app with this field in use. With [web], the detection sees it on a web page. With null, the detection is off. */
    private fun inApp(pkg: String, type: Int, web: Boolean? = null) {
        focus(password = false)
        keyboard.currentInputEditorInfo.apply { packageName = pkg; inputType = type; fieldId = type }
        set(LoginFocusService::class.java, "active", null, if (web == null) null else detection)
        if (web != null) {
            val field = node(pkg, "app/field").apply { isEditable = true; isFocused = true }
            shadowOf(detection as AccessibilityService).setRootInActiveWindow(
                node(pkg, null, null, if (web) node(pkg, null, null, field).apply { className = "android.webkit.WebView" } else field))
        }
        call("refreshVaultUi", keyboard.currentInputEditorInfo)
    }

    private fun installApps() {
        for ((name, key) in listOf(app to "0304", named to "0506")) shadowOf(context.packageManager).installPackage(PackageInfo().apply {
            packageName = name
            signingInfo = SigningInfo().also { shadowOf(it).setSignatures(arrayOf(Signature(key))) }
        })
        val accounts = JSONArray().put(account("inapp", "app.example") { put("pkg", app).put("signature", requireNotNull(context.signer(app))) })
            .put(account("chat1", "whatsapp.com") { put("totp", "JBSWY3DPEHPK3PXP") }).put(account("bank", "bank.example"))
        NativeVault(context).replace("one", accounts, accounts)
        FillMemory.authorize(context, "one")
        assertEquals(3, NativeVault(context).records().length())
    }

    private fun dialog() = org.robolectric.shadows.ShadowDialog.getLatestDialog() as android.app.AlertDialog?
    private fun message() = dialog()?.takeIf { it.isShowing }?.findViewById<android.widget.TextView>(android.R.id.message)?.text?.toString()
    private fun press(button: Int) { dialog()!!.getButton(button).performClick(); pass() }
    private fun question(id: String) = context.getString(R.string.keyboard_web_page, id)

    /** Taps an account in the search that is open. */
    private fun tap(title: String) {
        fun lists(view: View): List<android.widget.ListView> = if (view is android.widget.ListView) listOf(view)
            else if (view is android.view.ViewGroup) (0 until view.childCount).flatMap { lists(view.getChildAt(it)) } else emptyList()
        val list = org.robolectric.shadows.ShadowDialog.getShownDialogs().filter { it.isShowing }
            .flatMap { lists(it.window!!.decorView) }.single { it.adapter != null }
        val at = (0 until list.adapter.count).single { (list.adapter.getItem(it) as String).startsWith("$title ·") }
        list.performItemClick(null, at, at.toLong())
        shadowOf(Looper.getMainLooper()).idle()
    }

    @Test fun aWebPageInsideAnAppGetsNoAccountByItself() {
        installApps()
        AutofillDomains.confirmApp(context, "one", named, context.signer(named))
        for ((pkg, own) in listOf(app to "inapp", named to "chat1")) {
            inApp(pkg, appText)
            assertEquals(own, header())
            for (type in listOf(webText, webSecret, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS,
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)) {
                inApp(pkg, type)
                assertEquals(null, header())
                assertEquals(emptySet<String>(), get("matching"))
            }
            // Only the detection knows a phone field of a page.
            inApp(pkg, InputType.TYPE_CLASS_PHONE, web = true)
            assertEquals(null, header())
            shadowOf(detection as AccessibilityService).setRootInActiveWindow(node("com.other", null))
            call("refreshVaultUi", keyboard.currentInputEditorInfo)
            assertEquals("while another window hides it", null, header())
            inApp(pkg, InputType.TYPE_CLASS_PHONE, web = false)
            assertEquals(own, header())
        }
        assertEquals(emptyList<String>(), arrived())
    }

    @Test fun aWebPageInsideAnAppIsAskedAboutEveryTime() {
        installApps()
        for (round in 1..2) {
            typed.clear()
            inApp(app, webText)
            call("fill", "all", null)
            assertEquals("the button opens the search", emptyList<String>(), arrived())
            tap("inapp")
            assertEquals(question("inapp"), message())
            press(android.content.DialogInterface.BUTTON_NEGATIVE)
            assertEquals(emptyList<String>(), arrived())
            tap("inapp")
            press(android.content.DialogInterface.BUTTON_POSITIVE)
            assertEquals("only the field in use", listOf("inapp-name"), arrived())
            assertEquals("and it is not kept", null, header())
            inApp(app, webSecret)
            assertEquals(null, header())
            call("fill", "password", null)
            assertEquals(listOf("inapp-name"), arrived())
            tap("inapp")
            assertEquals(question("inapp"), message())
            press(android.content.DialogInterface.BUTTON_POSITIVE)
            assertEquals(listOf("inapp-name", "inapp-secret"), arrived())
        }
        assertEquals(false, NativeVault.isWaiting(context, "one"))
    }

    @Test fun aCodeGoesIntoAWebPageToo() {
        installApps()
        inApp(app, webText)
        call("fill", "otp", null)
        tap("chat1")
        press(android.content.DialogInterface.BUTTON_POSITIVE)
        assertEquals(true, arrived().single().matches(Regex("[0-9]{6}")))
    }

    /** The app opened a page while the search was open, so nobody was asked about it. */
    @Test fun aPickForTheAppIsNotFilledIntoAPage() {
        installApps()
        inApp(app, InputType.TYPE_CLASS_PHONE, web = false)
        pick("inapp")
        shadowOf(detection as AccessibilityService).setRootInActiveWindow(node(app, null, null,
            node(app, "app/field").apply { isEditable = true; isFocused = true; className = "android.webkit.WebView" }))
        searchCloses()
        assertEquals(emptyList<String>(), arrived())
    }

    @Test fun anAppKnownByItsNameIsAskedAboutOnceTogetherWithAutofill() {
        installApps()
        val signature = context.signer(named)
        inApp(named, appText)
        assertEquals("chat1", header())
        call("fill", "username", null)
        assertEquals(context.getString(R.string.fill_new_app, "chat1"), message())
        press(android.content.DialogInterface.BUTTON_NEGATIVE)
        assertEquals(emptyList<String>(), arrived())
        assertEquals(false, AutofillDomains.isConfirmedApp(context, "one", named, signature))
        call("fill", "username", null)
        press(android.content.DialogInterface.BUTTON_POSITIVE)
        assertEquals(listOf("chat1-name"), arrived())
        assertEquals("autofill does not ask again", true, AutofillDomains.isConfirmedApp(context, "one", named, signature))
        inApp(named, appSecret)
        call("fill", "password", null)
        pass()
        assertEquals(listOf("chat1-name", "chat1-secret"), arrived())
    }

    @Test fun theSearchAsksAboutANewAppToo() {
        installApps()
        inApp(named, appSecret)
        call("showAccountPicker", null)
        tap("bank")
        assertEquals(context.getString(R.string.fill_new_app, "bank"), message())
        assertEquals(emptyList<String>(), arrived())
        press(android.content.DialogInterface.BUTTON_POSITIVE)
        assertEquals(listOf("bank-secret"), arrived())
    }

    @Test fun aLinkedAccountAndAConfirmedAppAreNotAskedAbout() {
        installApps()
        inApp(app, appText)
        call("fill", "username", null)
        pass()
        assertEquals(listOf("inapp-name"), arrived())
        AutofillDomains.confirmApp(context, "one", named, context.signer(named))
        inApp(named, appText)
        call("fill", "username", null)
        pass()
        assertEquals(listOf("inapp-name", "chat1-name"), arrived())
        assertEquals(null, message())
    }

    /** Another window hides the app, so nobody knows whether a phone field is on a page. */
    @Test fun whileTheAppIsHiddenItCanBeAPage() {
        installApps()
        fun hide() {
            shadowOf(detection as AccessibilityService).setRootInActiveWindow(node("com.other", null))
            call("refreshVaultUi", keyboard.currentInputEditorInfo)
        }
        inApp(app, InputType.TYPE_CLASS_PHONE, web = false)
        assertEquals("inapp", header())
        hide()
        assertEquals(null, header())
        call("fill", "password", null)
        tap("inapp")
        assertEquals(question("inapp"), message())
        press(android.content.DialogInterface.BUTTON_NEGATIVE)
        assertEquals(emptyList<String>(), arrived())
        tap("inapp")
        press(android.content.DialogInterface.BUTTON_POSITIVE)
        assertEquals(listOf("inapp-secret"), arrived())
        typed.clear()
        // Picked while it was surely the app: that waits until the app is seen again.
        inApp(app, InputType.TYPE_CLASS_PHONE, web = false)
        pick("inapp")
        hide()
        call("searchClosed"); pass(500)
        assertEquals(emptyList<String>(), arrived())
        shadowOf(detection as AccessibilityService).setRootInActiveWindow(node(app, null, null, node(app, "app/field").apply { isEditable = true; isFocused = true }))
        pass(500)
        assertEquals(listOf("user=inapp-name"), arrived().map { if ("=" in it) it.replace("field=", "user=") else "user=$it" })
    }

    @Test fun anAppThatNamesNoFieldIsStillTheApp() {
        installApps()
        inApp(app, InputType.TYPE_CLASS_PHONE, web = false)
        fun window(vararg children: AccessibilityNodeInfo) {
            shadowOf(detection as AccessibilityService).setRootInActiveWindow(node(app, null, null, *children))
            call("refreshVaultUi", keyboard.currentInputEditorInfo)
        }
        window(node(app, "app/drawn"))
        assertEquals("inapp", header())
        window(node(app, "app/drawn"), node(app, "unreadable"))
        assertEquals("what Android cannot read can be a page", null, header())
        window(node(app, "app/drawn"))
        assertEquals("inapp", header())
        window(node(app, "app/drawn"), node(app, null).apply { className = "android.webkit.WebView" })
        assertEquals(null, header())
    }

    /** The field in use is the one of the app, but the password field in the same window belongs to a page. */
    @Test fun bothFieldsAreNeverFilledIntoAPageBelowTheField() {
        installApps()
        inApp(app, InputType.TYPE_CLASS_PHONE, web = false)
        val password = { node(app, "app/password").apply { isEditable = true; isPassword = true } }
        fun window(second: AccessibilityNodeInfo) = shadowOf(detection as AccessibilityService).setRootInActiveWindow(
            node(app, null, null, node(app, "app/field").apply { isEditable = true; isFocused = true }, second))
        window(node(app, null, null, password()).apply { className = "android.webkit.WebView" })
        assertEquals(false, detection.fillBoth(app, "name", "secret") {})
        assertEquals(emptyList<String>(), arrived())
        window(password())
        assertEquals(true, detection.fillBoth(app, "name", "secret") {})
    }

    /** All goes on to the next field by itself, and that one can be on a page. */
    @Test fun thePasswordAfterTheUserNameNeverGoesIntoAPage() {
        installApps()
        set(InputMethodService::class.java, "mInputBinding", keyboard,
            android.view.inputmethod.InputBinding(BaseInputConnection(View(context), false), android.os.Binder(), 10001, 1))
        for ((next, expected) in listOf(webSecret to 1, appSecret to 2)) {
            typed.clear()
            inApp(app, appText)
            call("fill", "all", null)
            keyboard.currentInputEditorInfo.apply { inputType = next; fieldId = next }
            pass(400)
            assertEquals(expected, arrived().size)
        }
        inApp(app, appText)
        typed.clear()
        call("fill", "all", null)
        inApp(app, InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD, web = true)
        pass(400)
        assertEquals("only the detection knows this page", listOf("inapp-name"), arrived())
    }
}
