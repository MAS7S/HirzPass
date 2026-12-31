package app.hirz.vault

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE
import android.view.autofill.AutofillManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.security.KeyStore
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.AfterClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A login that Android saves goes into the vault while the app is closed: the real library, database, keystore and autofill.
 * This phone has a screen lock but no fingerprint, so the window asks for the master password.
 */
@RunWith(AndroidJUnit4::class)
class LoginSaveTest : SealedVaultChecks() {
    companion object {
        private const val PIN = "1470"
        private val instrumentation = InstrumentationRegistry.getInstrumentation()

        private fun shell(command: String) = ParcelFileDescriptor.AutoCloseInputStream(
            instrumentation.uiAutomation.executeShellCommand(command)).use { String(it.readBytes()) }

        /** The other tests need a phone without a screen lock. */
        @JvmStatic @AfterClass fun removePin() { shell("locksettings clear --old $PIN") }
    }

    override val context: Context = instrumentation.targetContext
    override val fixture by lazy { instrumentation.context.assets.open("native-core-web.json").bufferedReader().use { it.readText() } }
    private val screen = instrumentation.uiAutomation
    private val whetherItAsks = LoginSave.asks

    private fun rows(name: String) = JSONObject(database.load(name, null, 0).toString()).getJSONArray("rows").let { all -> List(all.length(), all::getJSONArray) }
    private fun waits() = NativeVault.isWaiting(context, "one")
    private fun change(more: JSONObject.() -> Unit = {}) = JSONObject().put("browser", true).put("host", "login.example.org")
        .put("pkg", "com.android.chrome").put("username", "person").put("password", "n\u00e9w \"/\\ \u0633\u0631").apply(more)
    private fun staged(change: JSONObject) = LoginToSave("one", NativeVault(context).stage("one", change), change)
    private fun save(login: LoginToSave, core: VaultCore = byDevice()) = core.use { LoginSave.save(context, found(), it, login) }
    private fun openForAutofill() {
        val begun = FillVault.begin() // It closes every open vault, so it comes first.
        assertTrue(FillVault.open(context, "one", byDevice(), begun))
    }
    private fun opened(name: String, envelope: String) =
        byDevice().use { JSONObject(String(it.openRecord(name, envelope)!!)) }

    @Before fun aPhoneWithAScreenLock() {
        if (!context.getSystemService(KeyguardManager::class.java).isDeviceSecure) shell("locksettings set-pin $PIN")
        shell("locksettings verify --old $PIN")
        // An earlier test may have made this key without a screen lock, and removing that ends the key.
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("hirz.fill.unwrap.v1")
        NativeVault(context).replace("one", JSONArray(), JSONArray())
        LoginSave.asks = { _, _ -> true } // As with a fingerprint.
    }

    @After fun noTraces() {
        LoginSave.asks = whetherItAsks
        context.getSharedPreferences(VaultAttempts.NAME, Context.MODE_PRIVATE).edit().clear().commit()
    }

    @Test fun aNewLoginIsInTheVaultAndWaitsForTheServer() {
        val login = staged(change())
        assertTrue(waits())
        assertTrue(save(login))
        assertFalse("the app has nothing left to do", waits())
        val name = login.token.removePrefix("pending.").replace("-", "")
        val sent = rows("outbox").single()
        assertEquals(row("one", name, 1, sent.getString(3), null, null).toString(), sent.toString())
        val saved = opened(name, database.saved("records", "one", name)!!.getString(3))
        assertEquals("n\u00e9w \"/\\ \u0633\u0631", saved.getString("password"))
        assertEquals("https://login.example.org", saved.getString("url"))
        assertFalse("autofill stays locked", FillVault.isOpen("one"))
        val again = matchingSavedAccount(NativeVault(context).index(), "person", "login.example.org", "com.android.chrome", null, true)
        assertEquals("the next save changes this login", name, again)
        assertTrue(save(staged(change { put("password", "next").put("recordId", again) })))
        assertEquals(2, rows("records").size)
    }

    /** A wrong password that still waits must not take the place of the right one, whoever saves it last. */
    @Test fun anOlderLoginDoesNotComeBack() {
        val now = System.currentTimeMillis()
        val older = staged(change { put("recordId", id).put("password", "typo").put("time", now - 60_000) })
        assertTrue(save(staged(change { put("recordId", id).put("password", "right").put("time", now - 1000) })))
        val waiting = NativeVault(context)
        assertTrue(save(older))
        val saved = opened(id, database.saved("records", "one", id)!!.getString(3))
        assertEquals("right", saved.getString("password"))
        assertEquals("typo", saved.getJSONArray("passwordHistory").getJSONObject(0).getString("password"))
        // The app took this one over while its window was still open.
        val taken = staged(change { put("recordId", id).put("password", "taken") })
        waiting.acknowledge(taken.token)
        val before = rows("records").toString()
        assertFalse(save(taken))
        assertEquals(before, rows("records").toString())
    }

    @Test fun anotherPasswordKeepsTheOneBeforeAndIsFilledInAtOnce() {
        val before = JSONObject(login.getString("text"))
        assertTrue(save(staged(change { put("recordId", id) })))
        val record = database.saved("records", "one", id)!!
        val old = JSONObject(login.getString("envelope"))
        assertEquals(old.getLong("revision") + 1, record.getLong(2))
        val saved = opened(id, record.getString(3))
        assertEquals(before.getString("password"), saved.getJSONArray("passwordHistory").getJSONObject(0).getString("password"))
        for (name in before.keys()) if (name !in listOf("username", "password", "passwordHistory", "passwordChangedAt", "lastUpdatedByEmail", "modifiedAt")) {
            assertEquals(name, before.get(name).toString(), saved.get(name).toString())
        }
        assertEquals(login.getString("envelope"), rows("outbox").single().getString(4))
        openForAutofill()
        assertEquals("n\u00e9w \"/\\ \u0633\u0631", FillVault.login(context, "one", id)!!.getString("password"))
        assertFalse(waits())
    }

    /** Whatever goes wrong, the login still waits for the app, and the vault is as it was. */
    @Test fun aLoginThatTheVaultCannotTakeWaitsAsBefore() {
        val before = rows("records").toString()
        fun stays(login: LoginToSave, core: VaultCore = byDevice()) {
            assertFalse(save(login, core))
            assertTrue(copy.contains(login.token))
            assertEquals(0, rows("outbox").size)
        }
        stays(staged(change { put("password", "x".repeat(LoginSave.MAX_BYTES)) }))
        stays(staged(change { put("recordId", "e".repeat(32)) }))
        val closed = byDevice()
        VaultCore.closeAll()
        stays(staged(change()), closed)
        assertEquals(before, rows("records").toString())
        write(record(id, login.getString("envelope"), JSONObject().put("id", id).put("envelope", JSONObject(login.getString("envelope"))).toString()))
        stays(staged(change { put("recordId", id) }))
        val login = staged(change())
        copy.edit().putString("profile", "two").commit()
        stays(login)
    }

    @Test fun aVaultThatIsOpenForAutofillAsksNothing() {
        openForAutofill()
        assertNull(LoginSave.start(context, staged(change())))
        LoginSave.worker.submit {}.get()
        assertEquals(1, rows("outbox").size)
        assertFalse(waits())
        FillVault.lock()
        assertTrue("a closed one asks", LoginSave.start(context, staged(change())) != null)
        LoginSave.asks = whetherItAsks
        assertNull("the fingerprint does not open it on this phone", LoginSave.start(context, staged(change())))
        assertEquals(1, rows("outbox").size)
    }

    private fun nodes(): List<AccessibilityNodeInfo> {
        fun all(node: AccessibilityNodeInfo): List<AccessibilityNodeInfo> =
            listOf(node) + (0 until node.childCount).mapNotNull(node::getChild).flatMap(::all)
        return screen.windows.mapNotNull { it.root }.flatMap(::all)
    }

    private fun <T : Any> waitFor(what: String, find: () -> T?): T {
        repeat(200) { find()?.let { found -> return found }; Thread.sleep(100) }
        throw AssertionError("$what never came. Requests: ${FillDiagnostics.snapshot()} Windows: ${screen.windows.map { it.title }}\n" +
            nodes().mapNotNull { it.text }.joinToString(" | "))
    }

    private fun type(field: AccessibilityNodeInfo, text: String) = assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,
        Bundle().apply { putCharSequence(ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }))
    private fun press(what: String, find: (AccessibilityNodeInfo) -> Boolean) =
        assertTrue(waitFor(what) { nodes().firstOrNull { it.isEnabled && find(it) } }.performAction(AccessibilityNodeInfo.ACTION_CLICK))

    /** Signs in to another app and lets Android save the login. The vault was open when the page came, and is locked again when it goes. */
    private fun signInElsewhere(password: String) {
        screen.serviceInfo = screen.serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
            AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS }
        openForAutofill()
        context.startActivity(Intent().setComponent(ComponentName(instrumentation.context.packageName, "app.hirz.vault.OtherAppLogin"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val name = waitFor("the login page") { nodes().firstOrNull { it.isEditable && it.hintText?.toString() == "username" } }
        // Android may have given the first field the focus already, and then refuses to do it again.
        waitFor("the focus") { true.takeIf { name.performAction(AccessibilityNodeInfo.ACTION_FOCUS) || name.refresh() && name.isFocused } }
        waitFor("the answer of HirzPass") { nodes().firstOrNull { it.text?.toString() == context.getString(R.string.autofill_search) } }
        type(name, "someone")
        type(waitFor("the password") { nodes().firstOrNull { it.isPassword && it.isEditable } }, password)
        FillVault.lock()
        press("the button of the page") { it.text?.toString().equals("Sign in to the other app", ignoreCase = true) }
        press("the question of Android") { it.viewIdResourceName == "android:id/autofill_save_yes" }
        waitFor("the master password") {
            nodes().firstOrNull { it.isPassword && it.isEditable && it.isEnabled && it.hintText?.toString() == context.getString(R.string.fill_master) }
        }
        assertTrue("the login is safe before anybody answers", waits())
        assertEquals(0, rows("outbox").size)
    }

    private fun withHirzPass(work: () -> Unit) {
        useKeyboard(ComponentName(context, HirzKeyboardService::class.java).flattenToShortString(), ::shell)
        shell("settings put secure autofill_service ${ComponentName(context, HirzAutofillService::class.java).flattenToString()}")
        try {
            waitFor("the autofill service") {
                true.takeIf { context.getSystemService(AutofillManager::class.java).hasEnabledAutofillServices() }
            }
            work()
        } finally {
            shell("settings delete secure autofill_service")
            shell("ime reset")
        }
    }

    @Test fun afterTheQuestionOfAndroidOneAnswerSavesTheLogin() = withHirzPass {
        signInElsewhere("typed there")
        type(nodes().first { it.isPassword && it.isEditable }, masterPassword)
        // The HirzPass keyboard has a button with the same name, so this one goes by its place in the dialog.
        press("the button") { it.viewIdResourceName == "android:id/button1" }
        val change = waitFor("the login in the vault") { rows("outbox").singleOrNull() }
        val saved = opened(change.getString(1), change.getString(3))
        assertEquals("typed there", saved.getString("password"))
        assertEquals("someone", saved.getString("username"))
        assertEquals(instrumentation.context.packageName, saved.getJSONArray("androidApps").getJSONObject(0).getString("pkg"))
        waitFor("no window of HirzPass") { true.takeIf { nodes().none { it.packageName == context.packageName && it.isPassword } } }
        assertFalse(waits())
    }

    @Test fun withoutAnAnswerTheLoginWaitsForTheApp() = withHirzPass {
        signInElsewhere("typed there")
        press("the way out") { it.viewIdResourceName == "android:id/button2" }
        waitFor("no window of HirzPass") { true.takeIf { nodes().none { it.packageName == context.packageName && it.isPassword } } }
        assertTrue(waits())
        assertEquals(0, rows("outbox").size)
    }
}
