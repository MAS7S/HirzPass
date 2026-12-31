package app.hirz.vault

import android.app.Activity
import android.app.assist.AssistStructure
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentSender
import android.content.pm.PackageInfo
import android.content.pm.Signature
import android.content.pm.SigningInfo
import android.os.Bundle
import android.os.CancellationSignal
import android.service.autofill.Dataset
import android.service.autofill.FillCallback
import android.service.autofill.FillContext
import android.service.autofill.FillRequest
import android.service.autofill.FillResponse
import android.service.autofill.SaveCallback
import android.service.autofill.SaveRequest
import android.util.Size
import android.view.View
import android.view.ViewStructure
import android.view.autofill.AutofillId
import android.view.autofill.AutofillManager
import android.view.autofill.AutofillValue
import android.view.inputmethod.InlineSuggestionsRequest
import android.widget.FrameLayout
import android.widget.ListView
import android.widget.RemoteViews
import android.widget.TextView
import android.widget.inline.InlinePresentationSpec
import androidx.autofill.inline.UiVersions
import androidx.autofill.inline.v1.InlineSuggestionUi
import java.security.Security
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowAutofillManager
import org.robolectric.shadows.ShadowDialog

/** HirzPass is the autofill service that the owner chose. */
@Implements(AutofillManager::class)
class ChosenAutofill : ShadowAutofillManager() {
    @Implementation fun hasEnabledAutofillServices() = true
}

/** What Android asks the service, with pages as browsers describe them, and what a tap on an option then fills. Made-up accounts. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], shadows = [ChosenAutofill::class])
class AutofillServiceTest {
    private val browser = "org.example.browser"
    private val app = "org.example.app"
    private val named = "com.whatsapp" // One of the apps that are known only by their package name.
    private val context = RuntimeEnvironment.getApplication()
    private val service by lazy { Robolectric.buildService(HirzAutofillService::class.java).create().get() }

    /** One view of a page or an app. A [domain] with https:// has a scheme for Android, and one without has none. */
    private class Node(
        val name: String, val type: Int = 0, val hint: String? = null, val focused: Boolean = false, val domain: String? = null,
        val visibility: Int = View.VISIBLE, val text: String? = null, val tag: String? = "input", val attributes: Map<String, String> = emptyMap(),
        vararg val children: Node, val value: String? = null, val hints: List<String> = listOfNotNull(hint),
    )

    private class Page(context: Context, val nodes: List<Node>, val ids: MutableMap<String, AutofillId>) : View(context) {
        private companion object { var lastId = 0 } // Two pages of one login never share an id.

        init { importantForAutofill = IMPORTANT_FOR_AUTOFILL_YES }

        override fun onProvideAutofillVirtualStructure(structure: ViewStructure, flags: Int) = fill(structure, nodes)

        private fun fill(parent: ViewStructure, nodes: List<Node>) {
            parent.childCount = nodes.size
            nodes.forEachIndexed { at, node ->
                val child = parent.newChild(at)
                child.setAutofillId(autofillId, ++lastId)
                ids[node.name] = requireNotNull(child.autofillId)
                child.setId(ids.size, null, null, node.name)
                child.setVisibility(node.visibility)
                child.setFocused(node.focused)
                node.domain?.let(child::setWebDomain)
                node.text?.let(child::setText)
                node.value?.let { child.setAutofillValue(AutofillValue.forText(it)) }
                node.hints.ifEmpty { null }?.let { child.setAutofillHints(it.toTypedArray()) }
                if (node.type != 0) {
                    child.setInputType(node.type)
                    child.setAutofillType(AUTOFILL_TYPE_TEXT)
                }
                node.tag?.let { tag ->
                    child.setHtmlInfo(child.newHtmlInfoBuilder(tag).apply { node.attributes.forEach { (name, value) -> addAttribute(name, value) } }.build())
                }
                fill(child, node.children.toList())
            }
        }
    }

    private class Option(val title: String, val values: Map<String, String?>, val sender: IntentSender?, val inline: Boolean)

    private val ids = mutableMapOf<String, AutofillId>()
    private var asked: FillContext? = null

    private fun hidden(on: Any, name: String): Any? = on.javaClass.getMethod(name).invoke(on)

    /** A browser gives [address] in the view of its address bar. */
    private fun page(vararg nodes: Node, address: String? = "github.com/login", domain: String? = "https://github.com") = listOfNotNull(
        address?.let { Node("url_bar", tag = null, text = it) }, Node("page", tag = null, domain = domain, children = nodes))

    private fun ask(nodes: List<Node>, pkg: String = browser, inline: Int = 0, manual: Boolean = false, state: Bundle? = null, pressed: String? = null): FillResponse? {
        ids.clear()
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.setContentView(FrameLayout(activity).apply { addView(Page(activity, nodes, ids)) })
        shadowOf(android.os.Looper.getMainLooper()).idle()
        val structure = AssistStructure::class.java.getDeclaredConstructor(Activity::class.java, Boolean::class.java, Int::class.java)
            .apply { isAccessible = true }.newInstance(activity, true, 0)
        AssistStructure::class.java.getDeclaredField("mActivityComponent").apply { isAccessible = true }.set(structure, ComponentName(pkg, "$pkg.Main"))
        val fill = FillContext::class.java.getConstructor(Int::class.java, AssistStructure::class.java, AutofillId::class.java)
            .newInstance(1, structure, requireNotNull(pressed?.let(ids::getValue) ?: ids.values.first())) as FillContext
        asked = fill
        val style = UiVersions.newStylesBuilder().addStyle(InlineSuggestionUi.newStyleBuilder().build()).build()
        val suggestions = if (inline == 0) null else InlineSuggestionsRequest.Builder(
            listOf(InlinePresentationSpec.Builder(Size(1, 1), Size(500, 100)).setStyle(style).build())).setMaxSuggestionCount(inline).build()
        val request = FillRequest::class.java.declaredConstructors.single { it.parameterCount == 7 }.apply { isAccessible = true }
            .newInstance(1, listOf(fill), emptyList<String>(), state, if (manual) FillRequest.FLAG_MANUAL_REQUEST else 0, suggestions, null) as FillRequest
        var response: FillResponse? = null
        val type = Class.forName("android.service.autofill.IFillCallback")
        val answer = java.lang.reflect.Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, method, values ->
            if (method.name == "onSuccess") response = values[0] as FillResponse?
            null
        }
        val callback = FillCallback::class.java.declaredConstructors.single { it.parameterCount == 2 }.apply { isAccessible = true }
            .newInstance(answer, 1) as FillCallback
        service.onFillRequest(request, CancellationSignal(), callback)
        activity.finish()
        return response
    }

    private fun options(response: FillResponse?): List<Option> {
        val names = ids.entries.associate { (name, id) -> id to name }
        return (response?.let { hidden(it, "getDatasets") } as List<*>?).orEmpty().map { dataset ->
            val fields = (hidden(dataset!!, "getFieldIds") as List<*>).map { names.getValue(it as AutofillId) }
            val menu = Dataset::class.java.getMethod("getFieldPresentation", Int::class.java).invoke(dataset, 0) as RemoteViews
            val inline = Dataset::class.java.getMethod("getFieldInlinePresentation", Int::class.java).invoke(dataset, 0)
            Option(menu.apply(context, FrameLayout(context)).findViewById<TextView>(android.R.id.text1).text.toString(),
                fields.zip((hidden(dataset, "getFieldValues") as List<*>).map { (it as AutofillValue?)?.textValue?.toString() }).toMap(),
                hidden(dataset, "getAuthentication") as IntentSender?, inline != null)
        }
    }

    private fun options(vararg nodes: Node, address: String? = "github.com/login", domain: String? = "https://github.com") =
        options(ask(page(*nodes, address = address, domain = domain)))

    private val search get() = context.getString(R.string.autofill_search)
    private fun List<Option>.titles() = map { it.title }
    private fun List<Option>.account(title: String) = single { it.title == title }

    private val text = 1 or 0xa0 // As a website has it.
    private val secret = 1 or 0xe0
    private fun user(name: String = "user", focused: Boolean = false, visibility: Int = View.VISIBLE) =
        Node(name, text, focused = focused, visibility = visibility, attributes = mapOf("autocomplete" to "username"))
    private fun password(name: String = "password", focused: Boolean = false, visibility: Int = View.VISIBLE, new: Boolean = false) =
        Node(name, secret, focused = focused, visibility = visibility, attributes = mapOf("autocomplete" to if (new) "new-password" else "current-password"))
    private fun code(focused: Boolean = false) = Node("code", text, focused = focused, attributes = mapOf("autocomplete" to "one-time-code"))

    private fun account(id: String, host: String, more: JSONObject.() -> Unit = {}) = JSONObject().put("id", id).put("title", id)
        .put("username", "$id-name").put("password", "$id-secret").put("hosts", JSONArray().put(host)).apply(more)

    @Suppress("UNCHECKED_CAST")
    private val table get() = browsers as MutableMap<String, Browser>

    private fun install(name: String, key: String): String {
        shadowOf(context.packageManager).installPackage(PackageInfo().apply {
            packageName = name
            signingInfo = SigningInfo().also { shadowOf(it).setSignatures(arrayOf(Signature(key))) }
        })
        return requireNotNull(context.signer(name))
    }

    @Before fun lockedVault() {
        newPhone()
        FakeKeys.entries.clear()
        FakeKeys.locked = false
        Security.addProvider(FakeKeys())
        val signed = install(browser, "0102")
        table[browser] = Browser(setOf(signed), listOf("url_bar"))
        val owner = install(app, "0304")
        install(named, "0506")
        val accounts = JSONArray().put(account("github1", "github.com")).put(account("github2", "github.com") { put("totp", "JBSWY3DPEHPK3PXP") })
            .put(account("bank", "bank.example")).put(account("inapp", "app.example") { put("pkg", app).put("signature", owner) })
            .put(account("browser", "old.example") { put("pkg", browser).put("signature", signed) })
            .put(account("chat1", "whatsapp.com")).put(account("chat2", "whatsapp.com"))
        NativeVault(context).replace("one", accounts, accounts)
    }

    private fun unlock() {
        FillMemory.authorize(context, "one")
        assertEquals(7, NativeVault(context).records().length())
    }

    @After fun forget() {
        table.remove(browser)
        FillMemory.clear()
        context.getSharedPreferences(NativeVault.PREFS_NAME, 0).edit().clear().commit()
        VaultDatabase.of(context).forget(context)
        Security.removeProvider("AndroidKeyStore")
    }

    // While the vault is locked.

    @Test fun aLockedVaultOffersTheAccountsOfTheWebsiteOneByOne() {
        val response = ask(page(user(focused = true), password()))
        assertNull("one entry for everything needs another tap after unlocking", hidden(response!!, "getAuthentication"))
        val options = options(response)
        assertEquals(listOf("github1", "github2", search), options.titles())
        for (option in options) {
            assertNotNull(option.sender)
            assertEquals("nothing but the name leaves the locked vault", mapOf("user" to null, "password" to null), option.values)
        }
    }

    /** The copy of the logins can be open, for example after a passkey, while the vault itself is not. */
    @Test fun aLockedVaultGivesNothingFromACopyThatIsStillOpen() {
        unlock()
        shadowOf(context.getSystemService(android.app.KeyguardManager::class.java)).setIsDeviceLocked(true)
        assertNotNull(FillMemory.read("one"))
        assertFalse(FillVault.ready(context, "one"))
        val options = options(user(focused = true), password())
        assertNotNull("still open", FillMemory.read("one"))
        assertEquals(listOf("github1", "github2", search), options.titles())
        for (option in options) {
            assertNotNull(option.sender)
            assertEquals(mapOf("user" to null, "password" to null), option.values)
        }
    }

    /** Android hides an option without a value once the field has text, for example the name from the last visit. */
    @Test fun aLockedVaultStaysOfferedOverAFieldWithText() {
        for (dataset in hidden(ask(page(user(focused = true), password()))!!, "getDatasets") as List<*>) {
            val filter = Dataset::class.java.getMethod("getFilter", Int::class.java).invoke(dataset, 0)
            val pattern = filter.javaClass.getField("pattern").get(filter) as java.util.regex.Pattern
            assertTrue(pattern.matcher("typed\nbefore").matches())
        }
    }

    @Test fun accountsComeBeforeTheSearchOnTheKeyboard() {
        fun shown(places: Int) = options(ask(page(user(focused = true), password()), inline = places)).filter { it.inline }.titles()
        assertEquals(listOf("github1", "github2", search), shown(5))
        assertEquals("the search keeps its place", listOf("github1", search), shown(2))
        unlock()
        assertEquals(listOf("github1", "github2", search), shown(5))
    }

    // What a tap does.

    private fun open(sender: IntentSender?, before: () -> Unit = {}): AutofillAuthActivity {
        val controller = Robolectric.buildActivity(AutofillAuthActivity::class.java, intent(sender))
        before()
        return controller.setup().get()
    }

    /** What happens after the fingerprint, which no test can give. */
    private fun open(window: AutofillAuthActivity) {
        AutofillAuthActivity::class.java.getDeclaredMethod("openPicker").apply { isAccessible = true }.invoke(window)
    }

    private fun intent(sender: IntentSender?): Intent {
        requireNotNull(sender).sendIntent(context, 0, null, null, null)
        return shadowOf(context).nextStartedActivity
    }

    private fun filled(activity: Activity): Map<String, String?>? {
        val result = shadowOf(activity).resultIntent?.getParcelableExtra<android.os.Parcelable>(AutofillManager.EXTRA_AUTHENTICATION_RESULT) ?: return null
        assertTrue("anything but one account needs another tap", result is Dataset)
        assertNull(hidden(result, "getAuthentication"))
        val names = ids.entries.associate { (name, id) -> id to name }
        return (hidden(result, "getFieldIds") as List<*>).map { names.getValue(it as AutofillId) }
            .zip((hidden(result, "getFieldValues") as List<*>).map { (it as AutofillValue).textValue.toString() }).toMap()
    }

    private fun list(activity: Activity): ListView? {
        fun find(view: View): ListView? = view as? ListView
            ?: (view as? android.view.ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
        return find(activity.window.decorView)
    }

    private fun choose(activity: Activity, title: String) {
        val list = requireNotNull(list(activity))
        val at = (0 until list.adapter.count).first { (list.adapter.getItem(it) as JSONObject).getString("title") == title }
        list.onItemClickListener!!.onItemClick(list, null, at, at.toLong())
    }

    private fun searchFor(activity: Activity, words: String) {
        fun find(view: View): android.widget.EditText? = view as? android.widget.EditText
            ?: (view as? android.view.ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
        requireNotNull(find(activity.window.decorView)).setText(words)
    }

    private fun ok(which: Int = android.content.DialogInterface.BUTTON_POSITIVE) {
        (ShadowDialog.getLatestDialog() as android.app.AlertDialog).getButton(which).performClick()
        shadowOf(android.os.Looper.getMainLooper()).idle()
    }

    @Test fun anAccountThatWasTappedFillsWithoutAnotherTap() {
        val tapped = options(user(focused = true), password()).account("github2")
        val activity = open(tapped.sender, ::unlock)
        assertEquals(mapOf("user" to "github2-name", "password" to "github2-secret"), filled(activity))
        assertTrue(activity.isFinishing)
        assertNull("no question for an account of this website", ShadowDialog.getLatestDialog())
        assertTrue(shadowOf(activity).resultIntent.getBooleanExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT_EPHEMERAL_DATASET, false))
    }

    @Test fun aLockedVaultGivesNothingToTheWindow() {
        val activity = open(options(user(focused = true), password()).account("github2").sender)
        assertNull(filled(activity))
        assertNull(list(activity))
    }

    @Test fun theSearchFillsAtOnceForThisWebsiteAndAsksForAnother() {
        unlock()
        val sender = options(user(focused = true), password()).account(search).sender
        val own = open(sender)
        choose(own, "github2")
        assertEquals(mapOf("user" to "github2-name", "password" to "github2-secret"), filled(own))
        val other = open(sender)
        searchFor(other, "bank")
        choose(other, "bank")
        assertNull("the owner did not confirm yet", filled(other))
        ok(android.content.DialogInterface.BUTTON_NEGATIVE)
        assertNull(filled(other))
        assertFalse(other.isFinishing)
        choose(other, "bank")
        ok()
        assertEquals(mapOf("user" to "bank-name", "password" to "bank-secret"), filled(other))
    }

    /** Its login leaves the page when the vault is locked in between. */
    @Test fun aVaultThatWasLockedMeanwhileFillsNothing() {
        unlock()
        val window = open(options(user(focused = true), password()).account(search).sender)
        FillMemory.clear()
        choose(window, "github2")
        assertNull(filled(window))
        assertFalse("it asks again", window.isFinishing)
        unlock()
        open(window)
        assertEquals("the choice still counts", mapOf("user" to "github2-name", "password" to "github2-secret"), filled(window))
    }

    @Test fun aCodeFieldNeedsNoOtherUnlock() {
        unlock()
        val options = options(user(focused = true), password(), code())
        assertNull("this account has no code", options.account("github1").sender)
        val values = filled(open(options.account("github2").sender))!!
        assertEquals("github2-secret", values["password"])
        assertEquals(6, values.getValue("code")!!.length)
    }

    @Test fun anAccountWithoutACodeIsNotOfferedForOneAlone() {
        unlock()
        assertEquals(listOf("github2", search), options(code(focused = true)).titles())
    }

    /** The link is in the vault already, and each new one would wait for the app to be opened. */
    @Test fun onlyANewLinkToAnAppIsSaved() {
        unlock()
        val fields = listOf(Node("user", text, hint = "username", focused = true, tag = null), Node("password", secret, hint = "password", tag = null))
        val sender = options(ask(fields, app)).account(search).sender
        choose(open(sender), "inapp")
        assertFalse(NativeVault.isWaiting(context, "one"))
        val other = open(sender)
        choose(other, "bank")
        ok()
        assertEquals(mapOf("user" to "bank-name", "password" to "bank-secret"), filled(other))
        assertTrue(NativeVault.isWaiting(context, "one"))
    }

    // An app that is known only by its package name.

    private val appFields = listOf(Node("user", text, hint = "username", focused = true, tag = null), Node("password", secret, hint = "password", tag = null))
    private fun named() = options(ask(appFields, named))
    private val chat1 = mapOf("user" to "chat1-name", "password" to "chat1-secret")
    private val nothing = mapOf("user" to null, "password" to null)

    @Test fun anAppKnownOnlyByItsNameIsConfirmedOnce() {
        unlock()
        val first = named()
        assertEquals(listOf("chat1", "chat2", search), first.titles())
        for (option in first) {
            assertNotNull("one tap must not be enough", option.sender)
            assertEquals("no login leaves the vault before the answer", nothing, option.values)
        }
        val refused = open(first.account("chat1").sender)
        assertNull(filled(refused))
        ok(android.content.DialogInterface.BUTTON_NEGATIVE)
        assertNull(filled(refused))
        assertTrue(refused.isFinishing)
        assertNotNull("a refusal is not remembered", named().account("chat1").sender)

        val window = open(named().account("chat1").sender)
        assertNull("the owner did not confirm yet", filled(window))
        ok()
        assertEquals(chat1, filled(window))

        val next = named()
        assertNull("the next one fills at once", next.account("chat1").sender)
        assertEquals(chat1, next.account("chat1").values)
        assertEquals("also with another account", "chat2-secret", next.account("chat2").values["password"])
        ShadowDialog.reset()
        val list = open(next.account(search).sender)
        choose(list, "chat2")
        assertEquals("chat2-secret", filled(list)!!["password"])
        assertNull(ShadowDialog.getLatestDialog())
    }

    @Test fun aNewAppIsConfirmedAfterUnlockingToo() {
        val window = open(named().account("chat1").sender, ::unlock)
        assertNull("the owner did not confirm yet", filled(window))
        ok()
        assertEquals(chat1, filled(window))
        FillMemory.clear()
        ShadowDialog.reset()
        assertEquals("only the question of the unlock is left", chat1, filled(open(named().account("chat1").sender, ::unlock)))
        assertNull(ShadowDialog.getLatestDialog())
    }

    @Test fun anotherAppWithTheSameNameIsAskedAboutAgain() {
        AutofillDomains.confirmApp(context, "one", named, context.signer(named))
        unlock()
        assertNull(named().account("chat1").sender)
        install(named, "0708")
        val option = named().account("chat1")
        assertNotNull(option.sender)
        assertEquals(nothing, option.values)
        assertNull(filled(open(option.sender)))
        install(named, "0506")
        assertTrue(AutofillDomains.isConfirmedApp(context, "one", named, context.signer(named)))
        assertFalse("not for another vault", AutofillDomains.isConfirmedApp(context, "two", named, context.signer(named)))
        assertTrue(AutofillDomains.forgetVault(context, "one"))
        assertNotNull("a deleted vault takes its answers along", named().account("chat1").sender)
    }

    @Test fun anAccountLinkedToTheSignatureOfTheAppNeedsNoQuestion() {
        val accounts = JSONArray().put(account("linked", "whatsapp.com") { put("pkg", named).put("signature", context.signer(named)) })
            .put(account("chat1", "whatsapp.com"))
        NativeVault(context).replace("one", accounts, accounts)
        val locked = named().account("linked").sender
        val unlocked = { FillMemory.authorize(context, "one"); assertEquals(2, NativeVault(context).records().length()) }
        assertEquals("linked-secret", filled(open(locked, unlocked))!!["password"])
        assertNull(ShadowDialog.getLatestDialog())
        val options = named()
        assertNull(options.account("linked").sender)
        assertEquals("linked-secret", options.account("linked").values["password"])
        assertNotNull("another account of this app is still asked about", options.account("chat1").sender)
    }

    @Test fun anAppWithoutASignatureIsNeverConfirmed() {
        AutofillDomains.confirmApp(context, "one", named, null)
        assertFalse(AutofillDomains.isConfirmedApp(context, "one", named, null))
        assertFalse(AutofillDomains.isConfirmedApp(context, "one", named, ""))
    }

    private fun pageInside(domain: String) =
        listOf(Node("page", tag = null, domain = domain, children = arrayOf(user(focused = true), password())))

    /** An app can open the website of anyone, and the owner confirmed only the app. */
    @Test fun anotherWebsiteInsideAnAppNeverGetsTheAccountsOfTheApp() {
        val accounts = JSONArray().put(account("chat1", "whatsapp.com")).put(account("bank", "bank.example"))
            .put(account("linked", "whatsapp.com") { put("pkg", named).put("signature", context.signer(named)) })
            .put(account("nowhere", "") { put("hosts", JSONArray()).put("pkg", named).put("signature", context.signer(named)) })
        NativeVault(context).replace("one", accounts, accounts)
        AutofillDomains.confirmApp(context, "one", named, context.signer(named))
        val unlocked = { FillMemory.authorize(context, "one"); assertEquals(4, NativeVault(context).records().length()) }
        for (domain in listOf("https://evil.example", "https://bank.example", "https://whatsapp.com.evil.example")) {
            FillMemory.clear()
            assertEquals(domain, listOf(search), options(ask(pageInside(domain), named)).titles())
            unlocked()
            val response = ask(pageInside(domain), named)
            assertNull("nothing to save for the app", hidden(response!!, "getSaveInfo"))
            val window = open(options(response).single().sender)
            for (title in listOf("chat1", "linked", "nowhere", "bank")) {
                searchFor(window, title)
                choose(window, title)
                assertNull("$domain asks for $title", filled(window))
                assertTrue(shadowOf(ShadowDialog.getLatestDialog()).title.contains(domain.removePrefix("https://")))
            }
            ok()
            assertEquals("bank-secret", filled(window)!!["password"])
            assertFalse("it does not become a login of the app", NativeVault.isWaiting(context, "one"))
        }
        // The website of the app itself, also on a subdomain, and the app without any website.
        for (fields in listOf(pageInside("https://whatsapp.com"), pageInside("https://www.whatsapp.com"), appFields)) {
            val response = ask(fields, named)
            assertEquals(setOf("chat1", "linked", "nowhere", search), options(response).titles().toSet())
            assertEquals("chat1-secret", options(response).account("chat1").values["password"])
            assertNotNull(hidden(response!!, "getSaveInfo"))
        }
    }

    @Test fun aLinkedAppGetsItsAccountsOnlyOnTheirOwnWebsite() {
        val accounts = JSONArray().put(account("inapp", "example.com") { put("pkg", app).put("signature", context.signer(app)) })
        NativeVault(context).replace("one", accounts, accounts)
        assertEquals(listOf("inapp", search), options(ask(pageInside("https://login.example.com"), app)).titles())
        assertEquals(listOf("inapp", search), options(ask(appFields, app)).titles())
        assertEquals(listOf(search), options(ask(pageInside("https://evil.example"), app)).titles())
    }

    private fun state(response: FillResponse?) = hidden(response!!, "getClientState") as Bundle

    /** Fills in the steps of a login, one page after the other, lets Android save it, and returns what waits for the app. */
    private fun saved(pkg: String, vararg steps: Pair<String, List<Node>>, password: String = "changed"): JSONObject {
        fun typed(nodes: List<Node>): List<Node> = nodes.map { node ->
            Node(node.name, node.type, node.hint, node.focused, node.domain, node.visibility, node.text, node.tag, node.attributes,
                *typed(node.children.toList()).toTypedArray(),
                value = when (node.name) { "user" -> "owner"; "password" -> password; else -> null })
        }
        var before: Bundle? = null
        val contexts = steps.map { (_, nodes) -> ask(typed(nodes), pkg, state = before).let { before = state(it) }; requireNotNull(asked) }
        val request = SaveRequest::class.java.declaredConstructors.single { it.parameterCount == 3 }.apply { isAccessible = true }
            .newInstance(ArrayList(contexts), before, ArrayList<String>()) as SaveRequest
        val type = Class.forName("android.service.autofill.ISaveCallback")
        var kept = false
        val answer = java.lang.reflect.Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { _, method, _ ->
            if (method.name == "onSuccess") kept = true
            null
        }
        service.onSaveRequest(request, SaveCallback::class.java.declaredConstructors.single { it.parameterCount == 1 }
            .apply { isAccessible = true }.newInstance(answer) as SaveCallback)
        assertTrue("saved", kept)
        FillMemory.authorize(context, "one")
        val waiting = NativeVault(context).pending("one")
        val change = waiting.getJSONObject(waiting.length() - 1)
        NativeVault(context).acknowledge(change.getString("token"))
        return change
    }

    private fun step(domain: String, vararg fields: Node) = domain to listOf(Node("page", tag = null, domain = domain, children = fields))
    private fun whole(domain: String) = step(domain, user(focused = true), password())

    /** An account as the app writes it into the index: with its user name and its apps. */
    private fun ownersAccount(host: String, pkg: String) {
        val rows = JSONArray().put(account("mine", host) {
            put("login", "owner").put("pkg", pkg).put("signature", context.signer(pkg))
            put("apps", JSONArray().put(JSONObject().put("pkg", pkg).put("signature", context.signer(pkg))))
        })
        NativeVault(context).replace("one", rows, rows)
        FillMemory.authorize(context, "one")
        assertEquals(1, NativeVault(context).records().length())
    }

    @Test fun aNewPasswordOnTheWebsiteOfAnAppChangesItsAccount() {
        ownersAccount("example.com", app)
        val change = saved(app, whole("https://login.example.com"))
        assertEquals("mine", change.optString("recordId"))
        assertEquals("changed", change.getString("password"))
        assertFalse("the page does not say whose app this is", change.has("signature"))
    }

    @Test fun anotherWebsiteNeverChangesTheAccountOfTheApp() {
        ownersAccount("example.com", app)
        val change = saved(app, whole("https://shop.example"))
        assertFalse(change.has("recordId"))
        assertFalse(change.has("signature"))
        assertEquals("the new account knows its website", "shop.example", change.getString("page"))
        ownersAccount("example.com", app)
        val open = saved(app, whole("http://shop.example"))
        assertFalse(open.has("recordId") || open.has("signature") || open.has("page"))
        ownersAccount("whatsapp.com", named)
        AutofillDomains.confirmApp(context, "one", named, context.signer(named))
        val own = saved(named, whole("https://www.whatsapp.com"))
        assertEquals("mine", own.optString("recordId"))
        assertEquals(context.signer(named), own.getString("signature"))
    }

    @Test fun theUserNameOfTheStepBeforeIsKeptOnTheSameWebsite() {
        val fields = arrayOf(user(focused = true)) to arrayOf(password(focused = true))
        fun login(first: String, second: String) = ownersAccount("example.com", app).let { saved(app, step(first, *fields.first), step(second, *fields.second)) }
        assertEquals("owner", login("https://login.example.com", "https://auth.example.com").getString("username"))
        assertEquals("", login("https://login.example.com", "https://shop.example").getString("username"))
        assertEquals("", login("https://one.co.uk", "https://two.co.uk").getString("username"))
    }

    @Test fun aPageThatSaysNothingAboutItselfIsNotTheApp() {
        fun titles(domain: String?) = options(ask(listOf(Node("page", tag = null, domain = domain, children = arrayOf(user(focused = true), password()))), app)).titles()
        assertEquals(listOf(search), titles(null))
        assertEquals("a page that the app brought", listOf("inapp", search), titles("file:///android_asset/login.html"))
    }

    @Test fun theQuestionStartsWithTheWebsiteThatIsAsking() {
        unlock()
        val window = open(options(ask(pageInside("https://whatsapp.com.login.evil.com"), named)).single().sender)
        searchFor(window, "bank")
        choose(window, "bank")
        assertTrue(shadowOf(ShadowDialog.getLatestDialog()).title.startsWith("evil.com · "))
    }

    /** Only one question, also for an account of something else. */
    @Test fun theSearchConfirmsANewAppToo() {
        unlock()
        val window = open(named().account(search).sender)
        searchFor(window, "bank")
        choose(window, "bank")
        ok()
        assertEquals("bank-secret", filled(window)!!["password"])
        assertNull(named().account("chat1").sender)
        val other = open(named().account(search).sender)
        searchFor(other, "bank")
        choose(other, "bank")
        assertNull("an account of something else is still asked about", filled(other))
    }

    @Test fun anUnknownFieldOfANewAppAsksBoth() {
        val fields = listOf(Node("new", secret, hint = "newPassword", tag = null), Node("field", text, focused = true, tag = null))
        val window = open(options(ask(fields, named)).account("chat1").sender, ::unlock)
        assertNull("first the app", (ShadowDialog.getLatestDialog() as android.app.AlertDialog).listView)
        ok()
        assertNull(filled(window))
        (ShadowDialog.getLatestDialog() as android.app.AlertDialog).listView.performItemClick(null, 1, 1)
        assertEquals(mapOf("field" to "chat1-secret"), filled(window))
    }

    @Test fun theQuickTileAlwaysAsks() {
        unlock()
        val quick = Robolectric.buildActivity(AutofillAuthActivity::class.java,
            Intent(context, AutofillAuthActivity::class.java).putExtra("quick", true).putExtra("profile", "one")).setup().get()
        assertNull(list(quick))
    }

    // Which fields.

    @Test fun hiddenCopiesOfAFieldDoNotStopTheLogin() {
        unlock()
        for (visibility in listOf(View.GONE, View.INVISIBLE)) {
            val options = options(user("old", visibility = visibility), password("trap", visibility = visibility), user(focused = true), password(),
                Node("box", tag = "div", visibility = visibility, children = arrayOf(password("inside"))))
            assertEquals(mapOf("user" to "github1-name", "password" to "github1-secret"), options.account("github1").values)
        }
    }

    @Test fun theNearestFieldsBelongToTheOneInUse() {
        unlock()
        fun form(focus: String) = options(user("user1", focus == "user1"), password("password1", focus == "password1"),
            user("user2", focus == "user2"), password("password2", focus == "password2")).account("github1").values
        val unnamed = options(user("other"), password("first"), Node("x1", text), password(focused = true)).account("github1")
        assertEquals("a field with a name wins", setOf("other", "password"), unnamed.values.keys)
        assertEquals(setOf("x1", "password"), options(Node("x1", text), password(focused = true)).account("github1").values.keys)
        assertEquals(setOf("user1", "password1"), form("user1").keys)
        assertEquals(setOf("user1", "password1"), form("password1").keys)
        assertEquals(setOf("user2", "password2"), form("user2").keys)
        assertEquals(setOf("user2", "password2"), form("password2").keys)
    }

    @Test fun aNewPasswordIsFilledOnlyWhereTheOwnerIs() {
        unlock()
        fun change(focus: String) = options(user(), password("current", focus == "current"), password("new", focus == "new", new = true),
            password("again", new = true)).account("github1").values
        assertEquals(setOf("user", "current"), change("current").keys)
        assertEquals(setOf("user", "new"), change("new").keys)
        // Android asks again for the next field only while no answer names it, so the first one must not.
        fun sign(focus: String) = ask(page(user(focused = focus == "user"), password("new", focus == "new", new = true), password("again", new = true)))!!
        fun saved(response: FillResponse) = (hidden(hidden(response, "getSaveInfo")!!, "getRequiredIds") as Array<*>).toList()
        val first = sign("user")
        assertEquals(setOf("user"), options(first).account("github1").values.keys)
        assertEquals(listOf(ids["user"]), saved(first))
        val second = sign("new")
        assertEquals(setOf("user", "new"), options(second).account("github1").values.keys)
        assertEquals("a new account can still be saved", listOf(ids["new"]), saved(second))
    }

    @Test fun whatTheWebsiteSaysCountsMoreThanTheName() {
        unlock()
        for (field in listOf(
            Node("search_user", text, focused = true, attributes = mapOf("autocomplete" to "section-a username webauthn")),
            Node("message", text, hint = "emailAddress", focused = true),
        )) assertEquals(field.name, listOf("github1", "github2", search), options(field).titles())
        assertEquals(emptyList<Option>(), options(Node("search_email", text, focused = true)))
        assertEquals(emptyList<Option>(), options(Node("search_box", text, focused = true, attributes = mapOf("autocomplete" to "off"))))
    }

    // Which website.

    @Test fun aWebsiteWithoutASchemeNeedsTheAddressBar() {
        fun titles(address: String?, domain: String?) = options(user(focused = true), password(), address = address, domain = domain).titles()
        assertEquals(listOf("github1", "github2", search), titles("https://github.com/login", "github.com"))
        assertEquals("the page of another website in a frame", listOf(search), titles("bank.example", "github.com"))
        assertEquals(listOf(search), titles(null, "github.com"))
        assertEquals(listOf(search), titles("http://github.com", "github.com"))
        assertEquals("http stays blocked", listOf(search), titles("github.com", "http://github.com"))
    }

    @Test fun aFrameGetsOnlyTheAccountsOfItsOwnWebsite() {
        fun frame(vararg children: Node, domain: String? = null) = Node("frame", tag = "iframe", domain = domain, children = children)
        val named = arrayOf(user(focused = true), password())
        assertEquals("with its own website", listOf("bank", search), options(frame(*named, domain = "https://bank.example")).titles())
        assertEquals("inside one without", listOf("bank", search),
            options(frame(Node("inner", tag = "form", domain = "https://bank.example", children = named))).titles())
        assertEquals("without a website", listOf(search), options(frame(*named)).titles())
        val mixed = options(user(focused = true), password(), Node("frame", tag = "iframe", children = arrayOf(password("inside")))).account("github1")
        assertEquals(setOf("user", "password"), mixed.values.keys)
        val two = options(Node("one", tag = "iframe", children = arrayOf(user(focused = true))), Node("two", tag = "iframe", children = arrayOf(password())))
        assertEquals("two frames without a website are not one", setOf("user"), two.account(search).values.keys)
    }

    /** A page in an app can hold frames too, and those are not the app. */
    @Test fun aFrameWithoutAWebsiteGetsNothingFromTheAppAroundIt() {
        unlock()
        val fields = arrayOf(user(focused = true), password())
        val frame = options(ask(listOf(Node("page", tag = null, domain = "https://app.example", children = arrayOf(
            Node("frame", tag = "iframe", children = fields)))), app))
        assertEquals(listOf(search), frame.titles())
        val window = open(frame.single().sender)
        searchFor(window, "inapp")
        choose(window, "inapp")
        assertNull("the owner did not confirm yet", filled(window))
        assertEquals(listOf("inapp", search), options(ask(listOf(Node("page", tag = null, domain = "https://app.example", children = fields)), app)).titles())
    }

    /** Some apps bring their login page with them. */
    @Test fun aPageOfTheAppItselfGetsTheAccountsOfTheApp() {
        fun titles(pkg: String, domain: String, vararg inside: Node) =
            options(ask(listOf(Node("page", tag = null, domain = domain, children = inside)), pkg)).titles()
        val fields = arrayOf(user(focused = true), password())
        for (own in listOf("file:///android_asset/login.html", "http://localhost", "http://127.0.0.1:8080"))
            assertEquals(own, listOf("inapp", search), titles(app, own, *fields))
        assertEquals(listOf(search), titles(app, "http://app.example", *fields))
        assertEquals("another app can answer there for a website", listOf(search),
            titles(app, "https://evil.example", Node("frame", tag = "iframe", domain = "http://localhost", children = fields)))
        assertEquals(listOf(search), titles(browser, "http://localhost", *fields))
    }

    @Test fun onlyNewPasswordsStillGetTheSearch() {
        assertEquals(listOf("github1", "github2", search), options(password("new", new = true), password("again", new = true)).titles())
    }

    @Test fun websitesWithoutHttpsAreNotOne() {
        fun fields(first: String, second: String) = options(
            Node("one", tag = "div", domain = first, children = arrayOf(user(focused = true))),
            Node("two", tag = "div", domain = second, children = arrayOf(password())), domain = null).account(search).values.keys
        assertEquals(setOf("user"), fields("http://a.example", "http://b.example"))
        assertEquals(setOf("user", "password"), fields("http://a.example", "http://a.example"))
    }

    @Test fun aLinkToAnAppCountsOnlyInThatApp() {
        val fields = listOf(Node("user", text, hint = "username", focused = true, tag = null), Node("password", secret, hint = "password", tag = null))
        assertEquals(listOf("inapp", search), options(ask(fields, app)).titles())
        unlock()
        assertEquals(listOf("inapp", search), options(ask(fields, app)).titles())
        // Older versions could save a login for a browser that they did not know, as if it was an app.
        val window = open(options(user(focused = true), password()).account(search).sender)
        assertEquals("github1", (list(window)!!.adapter.getItem(0) as JSONObject).getString("title"))
    }

    @Test fun anUnknownFieldAsksWhichValueItWants() {
        val field = Node("field", text, focused = true, attributes = mapOf("name" to "x1"))
        val tapped = options(field).account("github1")
        val activity = open(tapped.sender, ::unlock)
        assertNull(filled(activity))
        val dialog = ShadowDialog.getLatestDialog() as android.app.AlertDialog
        dialog.listView.performItemClick(null, 1, 1)
        assertEquals(mapOf("field" to "github1-secret"), filled(activity))
    }

    // The owner asks: a long press on a field, then Autofill.

    private fun silent(focused: Boolean = true, type: Int = 1, name: String = "x1") = Node(name, type, focused = focused, tag = null, value = "typed words")
    private fun recorded() = FillDiagnostics.snapshot().let { it.getJSONObject(it.length() - 1) }

    @Test fun aFieldThatSaysNothingIsOfferedOnlyWhenTheOwnerAsks() {
        assertNull(ask(listOf(silent()), named))
        assertEquals("unclear", recorded().getString("result"))
        val options = options(ask(listOf(silent()), named, manual = true))
        assertEquals(setOf("chat1", "chat2", search), options.titles().toSet())
        assertTrue(options.all { it.values == mapOf("x1" to null) && it.sender != null })
        val window = open(options.account("chat1").sender, ::unlock)
        ok() // The question about an app that is known only by its name stays.
        assertNull("which value is the choice of the owner", filled(window))
        (ShadowDialog.getLatestDialog() as android.app.AlertDialog).listView.performItemClick(null, 1, 1)
        assertEquals(mapOf("x1" to "chat1-secret"), filled(window))
    }

    @Test fun anAppMayNotSayWhichFieldIsInUse() {
        val fields = listOf(silent(false, name = "x1"), silent(false, name = "x2"))
        assertNull(ask(fields, named))
        assertEquals(setOf("x2"), options(ask(fields, named, manual = true, pressed = "x2")).account("chat1").values.keys)
    }

    @Test fun aLongPressAnswersInEveryTextField() {
        val multiline = 1 or android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE
        for (field in listOf(silent(type = multiline), silent(name = "search_box"), silent(name = "message"))) {
            assertNull(field.name, ask(listOf(field), app))
            assertEquals(field.name, listOf("inapp", search), options(ask(listOf(field), app, manual = true)).titles())
        }
        assertNull("not a text field", ask(listOf(silent(type = 0)), named, manual = true))
        assertEquals("none", recorded().getString("result"))
    }

    @Test fun aLongPressFillsTheFieldUnderTheFinger() {
        val fields = listOf(silent(), Node("other", 1, tag = null), Node("password", 1 or 0x80, tag = null))
        assertEquals(mapOf("x1" to null), options(ask(fields, named, manual = true)).account("chat1").values)
        unlock()
        assertNotNull("a login typed there is still saved", hidden(ask(fields, named, manual = true)!!, "getSaveInfo"))
    }

    @Test fun theAddressBarNeverGetsALogin() {
        for (type in listOf(1, 1 or android.text.InputType.TYPE_TEXT_VARIATION_URI)) {
            val bar = Node("url_bar", type, focused = true, tag = null, text = "github.com")
            assertNull(ask(listOf(bar, Node("page", tag = null, domain = "https://github.com")), manual = true))
        }
    }

    @Test fun theRecordHasNothingThatWasTyped() {
        ask(listOf(silent(), Node("password", 1 or 0x80, tag = null, value = "typed secret")), named, manual = true)
        val row = recorded()
        assertEquals(setOf("time", "pkg", "inline", "manual", "users", "passwords", "codes", "unclear", "host", "matches", "result"), row.keys().asSequence().toSet())
        assertFalse(row.toString().contains("typed"))
        assertEquals(listOf(named, true, 0, 1, 1, 2, "accounts"),
            listOf("pkg", "manual", "users", "passwords", "unclear", "matches", "result").map(row::get))
        ask(listOf(silent()), context.packageName)
        assertEquals("the fields of HirzPass itself push nothing out", named, recorded().getString("pkg"))
        repeat(6) { ask(listOf(silent()), app) }
        assertEquals(5, FillDiagnostics.snapshot().length())
    }

    /** A search is no username, wherever it stands and whatever it is called. */
    @Test fun aSearchOrAMessageIsNeverPartOfALogin() {
        unlock()
        val secretField = Node("password", 1 or 0x80, tag = null)
        val web = listOf(Node("q", text, focused = true, attributes = mapOf("type" to "search", "placeholder" to "Search emails")), password())
        for ((nodes, pkg) in listOf(listOf(silent(name = "search_box"), secretField) to app, listOf(silent(name = "email_message")) to app,
            page(*web.toTypedArray()) to browser)) {
            val response = ask(nodes, pkg, manual = true)
            val pressed = if (pkg == browser) "q" else nodes[0].name
            for (option in options(response)) {
                assertEquals(mapOf(pressed to null), option.values)
                assertNotNull(option.sender)
            }
            val state = hidden(response!!, "getClientState") as Bundle?
            assertNull("what is typed there is no username", state?.getParcelable<AutofillId>("user"))
        }
        // The real one before it is still found.
        val fields = listOf(silent(false, name = "x1"), silent(name = "search_box"), secretField)
        val state = hidden(ask(fields, app, manual = true)!!, "getClientState") as Bundle
        assertEquals(ids["x1"], state.getParcelable<AutofillId>("user"))
    }

    @Test fun theFieldOfAndroidCountsMoreThanTheFocusOfTheApp() {
        val fields = listOf(silent(name = "x1"), silent(false, name = "x2"))
        assertEquals(setOf("x2"), options(ask(fields, named, manual = true, pressed = "x2")).account("chat1").values.keys)
    }

    @Test fun aLongPressOnAPageWithoutHttpsOrInAFrameWithoutANameOffersOnlyTheSearch() {
        val field = Node("x1", text, focused = true)
        assertEquals(listOf(search), options(ask(page(field, address = "http://github.com", domain = "http://github.com"), manual = true)).titles())
        val frame = Node("frame", tag = "iframe", children = arrayOf(field))
        assertEquals(listOf(search), options(ask(page(frame, address = null), manual = true)).titles())
    }

    @Test fun theRecordSaysWhenTheAnswerWasNotForTheFieldInUse() {
        val drawn = Node("drawn", tag = null)
        ask(listOf(drawn, Node("password", 1 or 0x80, tag = null)), named, pressed = "drawn")
        assertEquals("elsewhere", recorded().getString("result"))
        ask(listOf(silent(name = "search_box")), app)
        assertEquals("a search is a text field", listOf("unclear", 1), listOf("result", "unclear").map(recorded()::get))
    }

    // A field can mention a password without being one.

    /** The field in an app under that name, and on a website with that name, and as a label. */
    private fun labelled(name: String, type: String = "text") = listOf(
        listOf(Node(name, 1, focused = true, tag = null)) to app,
        page(Node("f", text, focused = true, attributes = mapOf("type" to type, "id" to name))) to browser,
        page(Node("f", text, focused = true, attributes = mapOf("type" to type, "placeholder" to name))) to browser)

    @Test fun aFieldThatOnlyMentionsAPasswordGetsNoneByItself() {
        unlock()
        val names = listOf("search_passwords", "searchPasswords", "Search passwords", "message_password", "messages_password", "searchpassword", "Filter passwords", "password_hint",
            "passwordHint", "Password hints", "forgotPassword", "forgot_password", "Hint for your password", "ابحث عن كلمة المرور", "رسالة مع كلمة المرور", "تلميح كلمة المرور")
        for (name in names) for ((nodes, pkg) in labelled(name)) {
            assertEquals("$name in $pkg", emptyList<String>(), options(ask(nodes, pkg)).titles())
            val options = options(ask(nodes, pkg, manual = true))
            assertTrue(search in options.titles() && options.size > 1)
            for (option in options) {
                assertEquals("$name in $pkg", listOf(null), option.values.values.toList())
                assertNotNull("the owner chooses the value", option.sender)
            }
        }
    }

    @Test fun theAddressForAForgottenPasswordGetsTheUsername() {
        unlock()
        for (name in listOf("forgot-password-email", "forgotPasswordEmail", "Email to reset your password", "retrieve-password-email",
            "forgotpasswordemail", "reset_password_mobile", "Mobile number to reset your password", "البريد لاستعادة كلمة المرور",
            "البريد الإلكتروني لاسترجاع كلمة المرور", "البريد لاعادة تعيين كلمة المرور", "رقم الجوال لاسترداد كلمة المرور",
            "الايميل لاستعادة كلمة المرور"))
            for ((nodes, pkg) in labelled(name)) {
                val options = options(ask(nodes, pkg))
                val account = if (pkg == app) "inapp" else "github1"
                assertEquals("$name in $pkg", listOf("$account-name"), options.account(account).values.values.toList())
            }
    }

    /** As Chrome describes a field: with its label and its own guess. */
    private fun chrome(name: String, label: String = "", guess: String = "", type: String = "text", autocomplete: String = "", focused: Boolean = false) =
        Node(name, if (type == "password") secret else 0, focused = focused, hint = autocomplete.ifEmpty { null }, attributes = mapOf("name" to name,
            "type" to type, "label" to label, "ua-autofill-hints" to guess, "id" to name, "crowdsourcing-autofill-hints" to "", "computed-autofill-hints" to guess))

    /** The address of a shop, where an account of the same website was offered for the first name. */
    @Test fun anAddressGetsNoLogin() {
        val form = listOf(
            chrome("ui_address.firstName", "First name", "NAME_FIRST"), chrome("ui_address.lastName", "Last name", "NAME_LAST"),
            chrome("ui_address.street", "Address", "ADDRESS_HOME_LINE1"), chrome("x7", "Apt, floor (optional)"),
            chrome("ui_address.city", "City", "ADDRESS_HOME_CITY"), chrome("ui_address.zipcode", "ZIP Code", "ADDRESS_HOME_ZIP"))
        for (at in form.indices) {
            val nodes = form.mapIndexed { i, node -> if (i != at) node else Node(node.name, focused = true, attributes = node.attributes) }.toTypedArray()
            for (open in listOf(false, true)) {
                if (open) unlock() else FillMemory.clear()
                assertNull(nodes[at].name, ask(page(*nodes)))
                assertEquals("unclear", recorded().getString("result"))
            }
            assertEquals("a long press still answers", setOf("github1", "github2", search), options(ask(page(*nodes), manual = true)).titles().toSet())
        }
    }

    @Test fun aNameOrACardAloneGetsNoLogin() {
        for (field in listOf(chrome("a", "Prénom", "NAME_FIRST", focused = true), chrome("a", "x", autocomplete = "given-name", focused = true),
            chrome("login_first_name", focused = true), chrome("a", "الاسم الأول", focused = true), chrome("a", "الرمز البريدي", focused = true),
            chrome("a", "Card number", "CREDIT_CARD_NUMBER", focused = true), chrome("a", autocomplete = "cc-csc", focused = true),
            chrome("a", "Name", "NAME_FULL", focused = true), Node("shipping_city", 1, focused = true)))
            assertNull(field.attributes.toString(), ask(page(field)))
        // What says nothing, or speaks of an account, is still answered.
        for (field in listOf(chrome("x1", focused = true), chrome("x1", "Email address", "EMAIL_ADDRESS", focused = true),
            chrome("x1", "Username or first name", focused = true), chrome("x1", "Email", autocomplete = "email", focused = true)))
            assertEquals(field.attributes.toString(), listOf("github1", "github2", search), options(field).titles())
    }

    /** The same forms as for the browser extension. A login is never lost: in doubt the accounts are offered. */
    private fun forms(offered: Boolean) {
        val forms = JSONArray(java.io.File(System.getProperty("hirz.repo"), "tests/fixtures/address-forms.json").readText()).objects().filter { it.getBoolean("offers") == offered }
        assertTrue(forms.size > 10)
        for (form in forms) for (open in listOf(false, true)) {
            if (open) unlock() else FillMemory.clear()
            val at = form.getString("at")
            fun nodes(inUse: String) = form.getJSONArray("fields").objects().map { field ->
                val name = field.getString("name")
                val type = field.optString("type", "text")
                Node(name, if (type == "password") secret else 0, focused = name == inUse,
                    hints = field.optString("autocomplete").split(' ').filter { it.isNotEmpty() },
                    visibility = if (field.optBoolean("hidden")) View.INVISIBLE else View.VISIBLE,
                    attributes = mapOf("name" to name, "id" to name, "type" to type, "label" to field.optString("label")))
            }.toTypedArray()
            // Android can keep the answer that another field of the form got first, so that must not have the accounts either.
            for (inUse in nodes(at).filter { it.visibility == View.VISIBLE }.map { it.name }.filter { !offered || it == at }) {
                val titles = options(ask(page(*nodes(inUse)))).filter { at in it.values }.titles()
                assertEquals("${form.getString("name")}: $at, asked in $inUse, open $open",
                    if (offered) listOf("github1", "github2", search) else emptyList<String>(), titles)
            }
            assertEquals(form.getString("name"), setOf("github1", "github2", search),
                options(ask(page(*nodes(at)), manual = true)).filter { at in it.values }.titles().toSet())
        }
    }

    @Test fun everyLoginKeepsItsAccounts() = forms(offered = true)

    @Test fun theEmailAndPhoneOfAnAddressGetNoLogin() = forms(offered = false)

    @Test fun aNewAccountKeepsNamesApart() {
        unlock()
        val form = arrayOf(chrome("first", "First name", "NAME_FIRST", focused = true), chrome("last", "Last name", "NAME_LAST"),
            chrome("mail", "Email", "EMAIL_ADDRESS", "email"), password())
        assertEquals("not where the owner is", setOf("mail", "password"), options(*form).account("github1").values.keys)
        // A last name right above the password is no username, but a plain "Name" can be one.
        assertEquals(setOf("password"), options(chrome("last", "Last name", "NAME_LAST"), password(focused = true)).account("github1").values.keys)
        assertEquals(mapOf("n" to "github1-name", "password" to "github1-secret"),
            options(chrome("n", "Name", "NAME_FULL"), password(focused = true)).account("github1").values)
    }

    /** The address for a forgotten password can stand between the username and the password of a login. */
    @Test fun theUsernameOfALoginComesBeforeAnAddressForAForgottenPassword() {
        unlock()
        for (inUse in listOf("username", "recovery", "pw")) for (recovery in listOf("Email to recover your password", "البريد لاستعادة كلمة المرور")) {
            val response = ask(page(Node("username", text, focused = inUse == "username"),
                Node("recovery", text, focused = inUse == "recovery", attributes = mapOf("type" to "text", "placeholder" to recovery)),
                Node("pw", secret, focused = inUse == "pw", attributes = mapOf("type" to "password"))))
            val filled = options(response).account("github1").values
            assertEquals("$recovery, in $inUse", mapOf((if (inUse == "recovery") inUse else "username") to "github1-name", "pw" to "github1-secret"), filled)
            val state = hidden(response!!, "getClientState") as Bundle
            assertEquals("$recovery, in $inUse", listOf(ids["username"], ids["pw"]), listOf("user", "pass").map { state.getParcelable<AutofillId>(it) })
        }
    }

    /** Many websites turn the field into a plain one to show the password. */
    @Test fun aRealPasswordFieldStaysOne() {
        unlock()
        for (name in listOf("password", "login_password", "Email password", "reset_password", "new_passcode", "forgotPassword_newPassword",
            "Password (hint: 8 letters)", "كلمة المرور", "كلمة المرور (تلميح: 8 أحرف)", "تأكيد كلمة المرور", "resetPasswordByEmail_newPassword",
            "resetByPhone_password", "reset_email_password", "iphone_reset_password", "username_password_reset", "forgot-password-form-new",
            "chat_password", "rocketChatPassword"))
            for ((nodes, pkg) in labelled(name)) {
                val account = if (pkg == app) "inapp" else "github1"
                assertEquals("$name in $pkg", listOf("$account-secret"), options(ask(nodes, pkg)).account(account).values.values.toList())
            }
        val marked = listOf(Node("search_password", 1 or 0x80, focused = true, tag = null) to app,
            Node("password_hint", 1, hint = "password", focused = true, tag = null) to app,
            Node("f", text, focused = true, attributes = mapOf("autocomplete" to "current-password", "id" to "search-password")) to browser,
            Node("f", text, focused = true, attributes = mapOf("type" to "password", "id" to "forgot-password-email")) to browser)
        for ((node, pkg) in marked) {
            val account = if (pkg == app) "inapp" else "github1"
            assertEquals(node.name, listOf("$account-secret"), options(ask(if (pkg == app) listOf(node) else page(node), pkg)).account(account).values.values.toList())
        }
    }

    @Test fun aSearchForPasswordsNextToALoginStaysEmpty() {
        unlock()
        val fields = listOf(Node("search_passwords", 1, tag = null), Node("email", 1, focused = true, tag = null), Node("secret", 1 or 0x80, tag = null))
        assertEquals(mapOf("email" to "inapp-name", "secret" to "inapp-secret"), options(ask(fields, app)).account("inapp").values)
    }

    /** What is typed into a new password field must never be saved as a username. */
    @Test fun aNewPasswordOfAResetFormIsNoUsername() {
        unlock()
        fun shown(id: String, label: String) = Node(id, text, focused = true, attributes = mapOf("type" to "text", "id" to id, "placeholder" to label))
        for (first in listOf(shown("resetByEmail_newPassword", "New password"), shown("resetPasswordByPhone_password", "Password"),
            shown("reset_email_new_password", "Your new password"), shown("resetPasswordByEmail_new", "كلمة المرور الجديدة"),
            shown("resetPasswordByEmail_confirm", "تأكيد كلمة المرور"), shown("resetPasswordByEmail_confirm", "Re-enter password"),
            shown("reset_password_by_phone_pwd", "أدخل كلمة المرور الجديدة"), shown("resetPasswordByEmail_2", "Create a password"),
            shown("resetPasswordByEmail_2", "Please enter new password"), shown("resetPasswordByEmail_2", "New password (min 8 characters)"),
            shown("reset-password-phone-confirm", "Retype password"), shown("resetPasswordByEmail_pwd", ""),
            shown("reset_password", "Must not contain your username"), shown("reset_new_password", "Must differ from your email"))) {
            val response = requireNotNull(ask(page(first, Node("confirm", secret, attributes = mapOf("type" to "password")))))
            assertEquals("github1-secret", options(response).account("github1").values[first.name])
            assertNull(first.name, (hidden(response, "getClientState") as Bundle).getParcelable<AutofillId>("user"))
        }
        // Even labels that mislead completely only offer the wrong thing.
        val misleading = ask(page(shown("reset", "Email to reset your password"), Node("confirm", secret, attributes = mapOf("type" to "password"))))
        assertNull((hidden(misleading!!, "getClientState") as Bundle).getParcelable<AutofillId>("user"))
    }

    /** A plain field of Android has many lines unless the app says otherwise, and an app can hide its text without telling. */
    @Test fun aPlainPasswordFieldOfAnAppIsFilledAndSaved() {
        unlock()
        val lines = 1 or android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE
        val response = ask(listOf(Node("user_email", 1, focused = true, tag = null), Node("password", lines, tag = null)), app)
        assertEquals(mapOf("user_email" to "inapp-name", "password" to "inapp-secret"), options(response).account("inapp").values)
        assertEquals(ids["password"], (hidden(response!!, "getClientState") as Bundle).getParcelable<AutofillId>("pass"))
    }

    /** Each label says one thing. */
    @Test fun aPasswordFieldCanExplainItself() {
        unlock()
        for (more in listOf(mapOf("placeholder" to "Hint: 8 letters"), mapOf("placeholder" to "Reminder: passwords are case sensitive"),
            mapOf("enterkeyhint" to "send"), mapOf("aria-label" to "Password, forgot your email or password?"))) {
            val field = Node("f", text, focused = true, attributes = mapOf("type" to "text", "name" to "password") + more)
            assertEquals("$more", "github1-secret", options(ask(page(field))).account("github1").values["f"])
        }
        val address = Node("f", text, focused = true, attributes = mapOf("type" to "text", "id" to "forgot-password-form", "placeholder" to "Email"))
        assertEquals("github1-name", options(ask(page(address))).account("github1").values["f"])
    }

    /** A website chooses its labels. The regular expressions of Android can take forever where those of this test do not. */
    @Test(timeout = 20_000) fun aVeryLongLabelTakesNoTime() {
        for (part in listOf("email to reset ", "email for reset ", "password new ", "a ", "1", "aA", "|", " ")) {
            val label = part.repeat(20_000)
            ask(page(Node("f", text, focused = true, attributes = mapOf("type" to "text", "name" to "some password", "id" to label, "placeholder" to "password${label}x"))))
        }
    }
}
