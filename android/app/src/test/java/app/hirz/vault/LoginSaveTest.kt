package app.hirz.vault

import android.content.Context
import android.os.Looper
import java.io.File
import java.security.Security
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock

/** What happens around the vault when Android saves a login. On a device, LoginSaveTest uses the real library too. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [27, 35])
class LoginSaveTest {
    private val context: Context = RuntimeEnvironment.getApplication()
    private val database get() = VaultDatabase.of(context)
    private val header = JSONObject().put("version", 1).put("vaultId", "a".repeat(32))
    private val id = "b".repeat(32)

    @Before fun aVault() {
        newPhone()
        FakeKeys.entries.clear()
        FakeKeys.locked = false
        Security.addProvider(FakeKeys())
        val token = database.open(this, true).getString("token")
        database.stage(token, JSONArray().put(JSONArray().put("vaults").put(row("one"))
            .put(row("one", "a".repeat(32), null, null, JSONObject().put("id", "one").put("header", header).toString()))))
        database.finishMove(token, JSONObject().put("vaults", 1).put("records", 0).put("outbox", 0))
    }

    @After fun clean() {
        database.forget(context)
        Security.removeProvider("AndroidKeyStore")
    }

    private fun row(vararg columns: Any?) = JSONArray(columns.map { it ?: JSONObject.NULL })
    private fun envelope(revision: Int, mark: String = "x") = """{"version":1,"revision":$revision,"nonce":"n","ciphertext":"$mark"}"""
    private fun rows(name: String) = JSONObject(database.load(name, null, 0).toString()).getJSONArray("rows").toString()
    private fun put(synced: String?, conflict: String? = null) = assertTrue(database.apply(database.revision(), JSONArray().put(
        JSONArray().put("records").put(row("one", id)).put(row("one", id, 3, envelope(3), synced, conflict, """{"more":1}"""))), null).getBoolean("saved"))
    private fun save(parent: String?, envelope: String, unchanged: Boolean = true, verify: (String) -> Unit = {}) =
        database.save("one", id, parent, envelope, { unchanged }, verify)

    /** Whole numbers can come back as another type of number, so the text of both is compared. */
    private fun sorted(value: Any?): Any? = when (value) {
        is JSONObject -> value.keys().asSequence().sorted().associateWith { sorted(value.get(it)) }.toString()
        is JSONArray -> (0 until value.length()).map { sorted(value.get(it)) }.toString()
        else -> value.toString()
    }

    @Test fun aLoginBecomesTheSameRecordAsInTheApp() {
        val fixture = JSONObject(File(System.getProperty("hirz.repo"), "tests/fixtures/autofill-saves.json").readText())
        val cases = fixture.getJSONArray("cases").objects()
        assertTrue(cases.size >= 15)
        for (case in cases) {
            val saved = mergedLogin(case.getJSONObject("change"), case.optJSONObject("previous"), fixture.getLong("now"))
            assertEquals(case.getString("name"), sorted(case.getJSONObject("saved")), sorted(saved))
        }
    }

    /** The core reads the bytes, and "?" in the place of half a character would be a silent loss. */
    @Test fun theTextIsWrittenAsTheAppWritesIt() {
        val text = savedText(JSONObject().put("a", "x\ud83d").put("b", "\ude00/\ud83d\ude00\\/"))
        assertEquals("{\"a\":\"x\\ud83d\",\"b\":\"\\ude00/\ud83d\ude00\\\\/\"}", text)
        assertFalse("?" in String(text.toByteArray()))
    }

    /** Otherwise the next visit would offer nothing and save the same login again as another one. */
    @Config(sdk = [35]) // The stand-in for Android 8 refuses the receiver that locks autofill with the screen.
    @Test fun autofillKnowsASavedLoginWithoutTheApp() {
        val vault = NativeVault(context)
        val change = JSONObject().put("browser", true).put("host", "login.example.org").put("username", "person").put("password", "secret")
        val login = mergedLogin(change, null, 1)!!
        vault.addToIndex("one", id, login)
        assertEquals("without a snapshot there is no index", 0, vault.index().length())
        vault.replace("one", JSONArray().put(JSONObject().put("id", "other").put("title", "Other").put("login", "person")
            .put("hosts", JSONArray().put("other.example"))), JSONArray())
        fun match(name: String) = matchingSavedAccount(vault.index(waiting = false), name, "login.example.org", "com.android.chrome", null, true)
        assertNull(match("person"))
        vault.addToIndex("two", id, login)
        assertNull("another vault", match("person"))
        vault.addToIndex("one", id, login)
        assertEquals(id, match("person"))
        assertFalse("secret" in vault.index().toString())
        val update = JSONObject(change.toString()).put("recordId", id).put("username", "someone").put("browser", false).put("pkg", "com.example").put("signature", "ab")
        vault.addToIndex("one", id, mergedLogin(update, login, 2)!!)
        assertEquals("one row for one login", listOf("other", id), vault.index().objects().map { it.getString("id") })
        assertNull(match("person"))
        assertEquals("the website stays", id, match("someone"))
        assertEquals(id, matchingSavedAccount(vault.index(), "someone", null, "com.example", "ab", false))
        vault.replace("one", JSONArray(), JSONArray())
        assertEquals("the app writes the whole index", 0, vault.index().length())
    }

    @Test fun aLockForgetsTheLoginThatIsAskedAbout() {
        LoginSave.ask(context, LoginToSave("one", "pending.a", JSONObject().put("password", "secret")))
        FillMemory.clear()
        assertNull(LoginSave.take("pending.a"))
    }

    @Test fun whatOnlyTheAppCanDecideIsLeftToIt() {
        val change = JSONObject().put("browser", true).put("host", "example.com").put("username", "person").put("password", "secret")
        val login = JSONObject().put("type", "password").put("title", "t").put("password", "before")
        val update = JSONObject(change.toString()).put("recordId", id)
        assertNull("the link of an app has no password", mergedLogin(JSONObject().put("recordId", id).put("pkg", "p").put("signature", "s"), login, 1))
        assertNull("the login is gone", mergedLogin(update, null, 1))
        assertNull("the name is taken", mergedLogin(change, login, 1))
        assertNull("in the trash", mergedLogin(update, JSONObject(login.toString()).put("trashed", true), 1))
        assertNull("something else", mergedLogin(update, JSONObject(login.toString()).put("type", "note"), 1))
    }

    /** The same rows that the page writes, see `commit` in vault-store.js and `rowsOf` in android-store.js. */
    @Test fun aChangeFollowsTheVersionBeforeIt() {
        put("""{"id":"$id","envelope":true,"updatedAt":null}""")
        save(envelope(3), envelope(4))
        val synced = JSONObject().put("id", id).put("envelope", JSONObject(envelope(3))).put("updatedAt", JSONObject.NULL).toString()
        assertEquals(JSONArray().put(row("one", id, 4, envelope(4), synced, null, """{"more":1}""")).toString(), rows("records"))
        assertEquals(JSONArray().put(row("one", id, 4, envelope(4), envelope(3), null)).toString(), rows("outbox"))
        save(envelope(4), envelope(5))
        assertEquals("what the server has stays known", synced, database.saved("records", "one", id)!!.getString(4))
        assertEquals(2, JSONArray(rows("outbox")).length())
    }

    @Test fun aRecordThatAnotherDeviceChangedIsNotTouched() {
        put(null)
        val before = rows("records")
        fun refuses(work: () -> Unit) {
            assertThrows(VaultDatabaseException::class.java) { work() }
            assertEquals(before, rows("records"))
            assertEquals("[]", rows("outbox"))
        }
        refuses { save(envelope(3, "other"), envelope(4)) }
        refuses { save(null, envelope(1)) }
        refuses { save(envelope(3), envelope(4), unchanged = false) }
        // A version that does not open again, before and after the rows are in the file.
        refuses { save(envelope(3), envelope(4)) { throw VaultDatabaseException("damaged") } }
        var reads = 0
        refuses { save(envelope(3), envelope(4)) { if (++reads == 2) throw VaultDatabaseException("damaged") } }
        put(null, """{"id":"$id","envelope":${envelope(4, "other")}}""")
        assertThrows("two versions wait for an answer", VaultDatabaseException::class.java) { save(envelope(3), envelope(4)) }
        assertEquals("[]", rows("outbox"))
    }

    @Test fun theLoginIsGivenToItsWindowOnceAndNotForLong() {
        fun login(token: String) = LoginToSave("one", token, JSONObject().put("host", "example.com").put("password", "secret"))
        val asked = LoginSave.ask(context, login("pending.a"))
        val intent = shadowOf(asked).savedIntent
        assertEquals(LoginSaveActivity::class.java.name, intent.component!!.className)
        assertEquals("only names leave the memory of the app", setOf("token", "host", "pkg"), intent.extras!!.keySet())
        assertNull(LoginSave.take("pending.b"))
        assertNull(LoginSave.take(null))
        assertEquals("secret", LoginSave.take("pending.a")!!.change.getString("password"))
        assertNull(LoginSave.take("pending.a"))
        LoginSave.ask(context, login("pending.c"))
        LoginSave.ask(context, login("pending.d"))
        assertNull("the newest question counts", LoginSave.take("pending.c"))
        shadowOf(Looper.getMainLooper()).idleFor(61, TimeUnit.SECONDS)
        assertNull(LoginSave.take("pending.d"))
    }

    @Test fun aWindowWithoutItsLoginClosesAndSavesNothing() {
        val window = Robolectric.buildActivity(LoginSaveActivity::class.java,
            android.content.Intent(context, LoginSaveActivity::class.java).putExtra("token", "pending.x")).create()
        assertTrue(window.get().isFinishing)
        assertEquals("[]", rows("records"))
    }

    /** Android can end the upload at any moment, so what is on the server must not stay unnoted for long. */
    @Test fun aSlowUploadIsNotedEveryFewSeconds() {
        val cloud = FakeCloud()
        val synced = JSONObject().put("id", "one").put("cloud", "hirz-bd58e:alice")
            .put("header", JSONObject(header.toString()).put("salt", "s".repeat(22)).put("nonce", "n".repeat(32)).put("ciphertext", "c".repeat(64)))
        assertTrue(database.apply(database.revision(), JSONArray().put(JSONArray().put("vaults").put(row("one"))
            .put(row("one", "a".repeat(32), "hirz-bd58e:alice", "hirz-bd58e:alice", synced.toString()))), null).getBoolean("saved"))
        cloud.header(synced.getJSONObject("header"))
        SyncSession.save(context, SyncAccount("alice", "refresh"))
        for (mark in "abcd") database.add("one", "$mark".repeat(32),
            """{"version":1,"revision":1,"nonce":"${"n".repeat(32)}","ciphertext":"${"$mark".repeat(32)}"}""", { true }) {}
        val waiting = mutableListOf<Int>()
        cloud.before = { name ->
            if (name == "commit") { waiting += database.waiting("hirz-bd58e:alice").size; ShadowSystemClock.advanceBy(1500, TimeUnit.MILLISECONDS) }
            null
        }
        try {
            assertEquals(PushResult.DONE, CloudPush(context, cloud.client).run())
        } finally {
            SyncSession.file(context).delete()
        }
        assertEquals(listOf(4, 4, 2, 2), waiting)
        assertEquals("[]", rows("outbox"))
    }
}
