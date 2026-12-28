package app.hirz.vault

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.UserNotAuthenticatedException
import java.io.InputStream
import java.io.OutputStream
import java.security.Key
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyPairGeneratorSpi
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.PublicKey
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import javax.crypto.KeyGenerator
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** A new passkey waits on the phone until its vault is open. It may neither get lost there nor be announced too early. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyStorageTest {
    private val context = RuntimeEnvironment.getApplication()
    private val prefs = context.getSharedPreferences(NativeVault.PREFS_NAME, Context.MODE_PRIVATE)
    private lateinit var vault: NativeVault

    private fun account(name: String) = JSONObject().put("type", "password").put("title", name).put("username", name).put("password", "")
        .put("url", "https://example.org").put("siteKey", JSONObject().put("rp", "example.org").put("id", "key-$name").put("createdAt", 5L))

    private fun snapshot(profile: String, vararg passkeys: String) {
        val rows = JSONArray()
        for (id in passkeys) rows.put(JSONObject().put("id", id).put("title", id)
            .put("siteKey", JSONObject().put("rp", "example.org").put("id", "key-$id")))
        vault.replace(profile, rows, rows)
    }

    @Before
    fun emptyPhone() {
        FakeKeys.entries.clear()
        Security.addProvider(FakeKeys())
        prefs.edit().clear().commit()
        FillMemory.clear()
        vault = NativeVault(context)
        snapshot("vault-a")
    }

    @After
    fun removeKeys() {
        FillMemory.clear()
        Security.removeProvider("AndroidKeyStore")
    }

    @Test
    fun aWaitingPasskeyReachesItsVaultAlsoWhenThePhoneHoldsNoOrAnotherVault() {
        val id = vault.savePasskey("vault-a", account("web"))
        for (change in listOf({ }, { NativeVault.clear(context) }, { snapshot("vault-b") })) {
            change()
            assertThrows(UserNotAuthenticatedException::class.java) { vault.pending("vault-a") }
            FillMemory.authorize(context, "vault-a")
            val waiting = vault.pending("vault-a").objects()
            assertEquals(listOf(id), waiting.map { it.getString("recordId") })
            assertEquals("web", waiting.single().getJSONObject("account").getString("title"))
            FillMemory.authorize(context, "vault-b")
            assertEquals(0, vault.pending("vault-b").length())
        }
    }

    @Test
    fun oneUnreadablePasskeyDoesNotKeepTheOthersOut() {
        val broken = vault.savePasskey("vault-a", account("broken"))
        val good = vault.savePasskey("vault-a", account("good"))
        prefs.edit().putString("passkey.$broken",
            JSONObject(prefs.getString("passkey.$broken", "")!!).put("data", "AAAA").toString()).commit()
        FillMemory.authorize(context, "vault-a")
        assertEquals(listOf(good), vault.pending("vault-a").objects().map { it.getString("recordId") })
        assertTrue(prefs.contains("passkey.$broken"))
    }

    @Test
    fun aNewPasskeyWorksAtOnceAndAfterARestartAndIsListedOnce() {
        assertThrows(Exception::class.java) { vault.keepPasskey("vault-a", account("early")) } // No fingerprint, no passkey.
        assertFalse(NativeVault.isWaiting(context, "vault-a"))
        FillMemory.authorize(context, "vault-a")
        val id = vault.keepPasskey("vault-a", account("web"))
        FillMemory.clear()
        vault = NativeVault(context) // As after a restart: only what is stored counts.
        assertEquals(listOf(id), vault.index().objects().map { it.getString("id") })
        assertThrows(UserNotAuthenticatedException::class.java) { vault.passkey(id, "vault-a") }
        FillMemory.authorize(context, "vault-a")
        assertEquals("example.org", vault.passkey(id, "vault-a").getString("rp"))
        snapshot("vault-a")
        assertTrue(NativeVault.isWaiting(context, "vault-a"))
        snapshot("vault-a", id)
        assertFalse(NativeVault.isWaiting(context, "vault-a"))
        assertEquals(listOf(id), vault.index().objects().map { it.getString("id") })
    }

    @Test
    fun thePasskeyIsNeverStoredInTheOpen() {
        FillMemory.authorize(context, "vault-a")
        vault.keepPasskey("vault-a", account("web"))
        val stored = prefs.all.values.joinToString()
        for (secret in listOf("example.org", "key-web", "siteKey")) assertFalse(stored.contains(secret))
    }

    @Test
    fun theWindowBehindTheFingerprintShowsNothing() {
        val window = Robolectric.buildActivity(SiteCredentialAuth::class.java).create().get().window
        assertEquals(0, (window.decorView.background as android.graphics.drawable.ColorDrawable).color)
        assertEquals(0, window.attributes.flags and android.view.WindowManager.LayoutParams.FLAG_DIM_BEHIND)
    }
}

/** The key store of Android does not exist on a computer. This one keeps ordinary keys in memory, for tests only. */
class FakeKeys : Provider("AndroidKeyStore", 1.0, "") {
    init {
        put("KeyStore.AndroidKeyStore", Store::class.java.name)
        put("KeyGenerator.AES", Aes::class.java.name)
        put("KeyPairGenerator.RSA", Rsa::class.java.name)
    }

    companion object { val entries = mutableMapOf<String, Any>() }

    class Aes : KeyGeneratorSpi() {
        private lateinit var name: String
        override fun engineInit(random: SecureRandom?) = Unit
        override fun engineInit(size: Int, random: SecureRandom?) = Unit
        override fun engineInit(spec: AlgorithmParameterSpec, random: SecureRandom?) { name = (spec as KeyGenParameterSpec).keystoreAlias }
        override fun engineGenerateKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { entries[name] = it }
    }

    class Rsa : KeyPairGeneratorSpi() {
        private lateinit var name: String
        override fun initialize(size: Int, random: SecureRandom?) = Unit
        override fun initialize(spec: AlgorithmParameterSpec, random: SecureRandom?) { name = (spec as KeyGenParameterSpec).keystoreAlias }
        override fun generateKeyPair(): KeyPair {
            val other = Security.getProviders("KeyPairGenerator.RSA").first { it.name != "AndroidKeyStore" }
            return KeyPairGenerator.getInstance("RSA", other).apply { initialize(2048) }.generateKeyPair().also { entries[name] = it }
        }
    }

    class Public(private val key: PublicKey) : Certificate("fake") {
        override fun getEncoded(): ByteArray = key.encoded
        override fun verify(key: PublicKey?) = Unit
        override fun verify(key: PublicKey?, provider: String?) = Unit
        override fun toString() = "fake"
        override fun getPublicKey() = key
    }

    class Store : KeyStoreSpi() {
        override fun engineGetKey(alias: String, password: CharArray?): Key? = when (val entry = entries[alias]) {
            is KeyPair -> entry.private
            else -> entry as? Key
        }
        override fun engineGetCertificate(alias: String): Certificate? = (entries[alias] as? KeyPair)?.let { Public(it.public) }
        override fun engineContainsAlias(alias: String) = alias in entries
        override fun engineDeleteEntry(alias: String) { entries.remove(alias) }
        override fun engineAliases(): Enumeration<String> = Collections.enumeration(entries.keys)
        override fun engineSize() = entries.size
        override fun engineIsKeyEntry(alias: String) = alias in entries
        override fun engineIsCertificateEntry(alias: String) = false
        override fun engineLoad(stream: InputStream?, password: CharArray?) = Unit
        override fun engineGetCertificateChain(alias: String): Array<Certificate>? = null
        override fun engineGetCreationDate(alias: String): Date? = null
        override fun engineSetKeyEntry(alias: String, key: Key?, password: CharArray?, chain: Array<out Certificate>?) = Unit
        override fun engineSetKeyEntry(alias: String, key: ByteArray?, chain: Array<out Certificate>?) = Unit
        override fun engineSetCertificateEntry(alias: String, cert: Certificate?) = Unit
        override fun engineGetCertificateAlias(cert: Certificate?): String? = null
        override fun engineStore(stream: OutputStream?, password: CharArray?) = Unit
    }
}
