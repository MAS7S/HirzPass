package app.hirz.vault

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.service.credentials.CallingAppInfo
import android.service.credentials.CreateCredentialRequest
import android.service.credentials.CredentialProviderService
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.exceptions.CreateCredentialCancellationException
import androidx.credentials.provider.PendingIntentHandler
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.AfterClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** The phone of this test has a screen lock but no fingerprint, so the window asks for the master password. */
@RunWith(AndroidJUnit4::class)
class PasskeySaveTest : PasskeySaveChecks() {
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
    private val attempts get() = context.getSharedPreferences(VaultAttempts.NAME, Context.MODE_PRIVATE)

    override fun checkOwner() {
        if (!context.getSystemService(android.app.KeyguardManager::class.java).isDeviceSecure) shell("locksettings set-pin $PIN")
        shell("locksettings verify --old $PIN")
        // An earlier test may have made this key without a screen lock, and removing that ends the key.
        java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("hirz.fill.unwrap.v1")
        NativeVault(context).replace("one", JSONArray(), JSONArray())
        assertTrue("the PIN opens the key", NativeVault(context).ownerConfirmed())
    }

    @After fun noAttempts() { attempts.edit().clear().commit() }

    private fun <T : Any> waitFor(what: String, find: () -> T?): T {
        repeat(300) { find()?.let { found -> return found }; Thread.sleep(100) }
        throw AssertionError("not on the screen: $what")
    }

    private fun node(matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        fun search(node: AccessibilityNodeInfo): AccessibilityNodeInfo? =
            if (matches(node)) node else (0 until node.childCount).firstNotNullOfOrNull { at -> node.getChild(at)?.let(::search) }
        return instrumentation.uiAutomation.rootInActiveWindow?.let(::search)
    }

    private fun press(id: Int) = assertTrue(waitFor("the button") {
        node { it.isClickable && it.isEnabled && it.text?.toString().equals(context.getString(id), ignoreCase = true) }
    }.performAction(AccessibilityNodeInfo.ACTION_CLICK))

    private fun answer(password: String) {
        val field = waitFor("the field") { node { it.isPassword && it.isEditable && it.isEnabled } }
        assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,
            Bundle().apply { putCharSequence(ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, password) }))
        press(R.string.fill_master_open)
    }

    /** The same as Android sends when a website in Chrome creates a passkey and HirzPass is chosen. */
    private fun fromChrome(excluded: List<String> = emptyList()): Intent {
        val options = JSONObject().put("rp", JSONObject().put("id", "example.org").put("name", "Example"))
            .put("user", JSONObject().put("id", "dXNlcg").put("name", "person@example.org").put("displayName", "Person"))
            .put("challenge", "Y2hhbGxlbmdlLWNoYWxsZW5nZQ").put("pubKeyCredParams", JSONArray().put(JSONObject().put("type", "public-key").put("alg", -7)))
            .put("excludeCredentials", JSONArray(excluded.map { JSONObject().put("type", "public-key").put("id", it) }))
        val signing = requireNotNull(context.packageManager.getPackageInfo("com.android.chrome", PackageManager.GET_SIGNING_CERTIFICATES).signingInfo)
        val request = CreatePublicKeyCredentialRequest(options.toString(), ByteArray(32) { 1 })
        return Intent(context, SiteCredentialAuth::class.java).putExtra("profile", "one").putExtra("host", "example.org")
            .putExtra(CredentialProviderService.EXTRA_CREATE_CREDENTIAL_REQUEST, CreateCredentialRequest(
                CallingAppInfo("com.android.chrome", signing, "https://login.example.org"), request.type, request.credentialData))
    }

    private fun result(request: Intent, answers: () -> Unit): Intent =
        ActivityScenario.launchActivityForResult<SiteCredentialAuth>(request).use {
            answers()
            assertEquals(Activity.RESULT_OK, it.result.resultCode)
            requireNotNull(it.result.resultData)
        }

    private fun created(result: Intent): String {
        assertNull(PendingIntentHandler.retrieveCreateCredentialException(result))
        val response = PendingIntentHandler.retrieveCreateCredentialResponse("androidx.credentials.TYPE_PUBLIC_KEY_CREDENTIAL", result)
        return JSONObject((response as CreatePublicKeyCredentialResponse).registrationResponseJson).getString("id")
    }

    /** Gradle copies the record from the device, and tests/native-core.test.mjs opens it with the code of the web app. */
    @Test fun aWebsiteGetsItsPasskeyAfterTheMasterPassword() {
        val key = created(result(fromChrome()) {
            answer("wrong")
            waitFor("the refusal") { node { it.text?.toString() == context.getString(R.string.fill_master_wrong) } }
            assertEquals(0, rows("outbox").length())
            answer(masterPassword)
        })
        assertEquals(1, rows("outbox").length())
        val change = rows("outbox").getJSONArray(0)
        val name = change.getString(1)
        assertEquals(change.getString(3), database.saved("records", "one", name)!!.getString(3))
        assertEquals(key, NativeVault(context).index().objects().single().getJSONObject("siteKey").getString("id"))
        assertTrue(copy.contains("passkey.$name"))
        assertTrue(attempts.all.isEmpty())
        assertFalse("autofill stays locked", FillVault.isOpen("one"))
        val output = InstrumentationRegistry.getArguments().getString("additionalTestOutputDir")
        assertTrue("Run this test with Gradle", output != null)
        File(output, "passkey-android.json").writeText(JSONObject().put("password", masterPassword).put("header", found().header)
            .put("id", name).put("envelope", change.getString(3)).put("key", key).toString())

        // The website knows this passkey, so it gets no second one.
        val again = result(fromChrome(listOf(key))) { answer(masterPassword) }
        assertTrue(PendingIntentHandler.retrieveCreateCredentialException(again) != null)
        assertEquals(1, rows("outbox").length())
    }

    @Test fun backDoesNotCloseTheWindowWhileAPasskeyIsBeingSaved() {
        ActivityScenario.launchActivityForResult<SiteCredentialAuth>(fromChrome()).use { screen ->
            waitFor("the field") { node { it.isPassword && it.isEditable && it.isEnabled } }
            screen.onActivity { it.unlock!!.stop(); assertTrue(it.gate.save()) }
            Thread.sleep(500)
            shell("input keyevent KEYCODE_BACK")
            Thread.sleep(1000)
            screen.onActivity { assertFalse(it.isFinishing); it.gate.reopen() }
            shell("input keyevent KEYCODE_BACK")
            assertTrue(PendingIntentHandler.retrieveCreateCredentialException(screen.result.resultData) is CreateCredentialCancellationException)
        }
        assertEquals(0, rows("outbox").length())
    }

    @Test fun aWebsiteGetsNothingWhenThePasswordIsNotTyped() {
        val result = result(fromChrome()) { press(android.R.string.cancel) }
        assertTrue(PendingIntentHandler.retrieveCreateCredentialException(result) is CreateCredentialCancellationException)
        assertEquals(0, rows("outbox").length())
        assertFalse(NativeVault.isWaiting(context, "one"))
    }
}
