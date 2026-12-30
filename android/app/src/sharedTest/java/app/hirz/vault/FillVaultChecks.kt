package app.hirz.vault

import android.content.Context
import android.security.keystore.UserNotAuthenticatedException
import android.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * A vault that the web app sealed (tests/fixtures/native-core-web.json, made-up data), moved into the real database. It opens
 * with the real library, and needs a phone that is on and unlocked.
 */
abstract class SealedVaultChecks {
    abstract val context: Context
    abstract val fixture: String

    protected val database get() = VaultDatabase.of(context)
    protected val saved: JSONObject by lazy { JSONArray(fixture).getJSONObject(0) }
    protected val login: JSONObject by lazy {
        val records = saved.getJSONArray("records")
        (0 until records.length()).map(records::getJSONObject).first { it.getString("name") == "login" }
    }
    protected val id: String get() = login.getString("id")
    protected val masterPassword: String get() = saved.getString("password")
    protected val page = Any()
    protected val copy get() = context.getSharedPreferences(NativeVault.PREFS_NAME, Context.MODE_PRIVATE)

    protected fun row(vararg columns: Any?) = JSONArray(columns.map { it ?: JSONObject.NULL })
    protected fun change(name: String, key: List<String>, row: JSONArray?) = JSONArray().put(name).put(JSONArray(key)).put(row ?: JSONObject.NULL)
    protected fun vault(header: JSONObject = JSONObject(saved.getString("header"))) = change("vaults", listOf("one"), row("one", null, null, null,
        JSONObject().put("id", "one").put("header", header).put("passkey", JSONObject().put("credentialId", "0".repeat(32))
            .put("native", true).put("method", "android-keystore-per-use").put("envelope", JSONObject(saved.getString("deviceEnvelope")))).toString()))
    protected fun record(id: String, envelope: String?, conflict: String? = null) =
        change("records", listOf("one", id), row("one", id, 1, envelope, null, conflict, null))

    protected fun write(vararg changes: JSONArray) {
        assertTrue(database.apply(database.revision(), JSONArray(changes.toList()), null).getBoolean("saved"))
    }

    protected fun secret(): ByteArray = Base64.decode(saved.getString("deviceSecret"), Base64.URL_SAFE)
    internal fun found() = requireNotNull(FillVault.find(context, "one"))
    protected fun byDevice() = found().let { VaultCore.unlockWithDevice(secret(), it.header, requireNotNull(it.deviceEnvelope)) }

    @Before fun move() {
        assertTrue(VaultCore.usable())
        FillVault.lock()
        database.forget(context)
        val token = database.open(page, true).getString("token")
        val rows = listOf(vault(), record(id, login.getString("envelope")))
        database.stage(token, JSONArray(rows))
        database.finishMove(token, JSONObject().put("vaults", 1).put("records", 1).put("outbox", 0))
        database.open(page, false)
    }

    @After fun forget() {
        FillVault.lock()
        copy.edit().clear().commit()
        database.leave(page) // The other tests share this database, and it moves no vaults while a page is open.
        database.forget(context)
    }
}

/** Autofill opens the vault itself. */
abstract class FillVaultChecks : SealedVaultChecks() {
    private val expected by lazy { JSONObject(login.getString("text")) }

    protected fun open(unlock: () -> VaultCore = ::byDevice) {
        val begun = FillVault.begin()
        assertTrue(FillVault.open(context, "one", unlock(), begun))
    }
    private fun password() = FillVault.login(context, "one", id)?.getString("password")

    @Test fun givesTheLoginAsTheWebAppSealedIt() {
        assertNull(password())
        open()
        val opened = requireNotNull(FillVault.login(context, "one", id))
        for (name in listOf("title", "username", "password", "totp")) assertEquals(name, expected.optString(name), opened.getString(name))
        assertEquals(setOf("id", "title", "username", "password", "totp"), opened.keys().asSequence().toSet())
        assertNull(FillVault.login(context, "two", id))
        assertFalse(FillVault.isOpen("two"))
        assertTrue(FillVault.isOpen("one"))
    }

    @Test fun opensWithTheMasterPasswordToo() {
        val typed = masterPassword.utf8()
        open { VaultCore.unlockWithPassword(typed, found().header) }
        assertArrayEquals(ByteArray(typed.size), typed)
        assertEquals(expected.getString("password"), password())
    }

    @Test fun aWrongKeyOpensNothing() {
        val vault = found()
        val byKey = assertThrows(VaultCoreException::class.java) { VaultCore.unlockWithDevice(ByteArray(32), vault.header, vault.deviceEnvelope!!) }
        val byPassword = assertThrows(VaultCoreException::class.java) { VaultCore.unlockWithPassword("wrong".utf8(), vault.header) }
        // FillUnlock tells a wrong password from other failures by this text.
        assertEquals(listOf("vault authentication failed", "vault authentication failed"), listOf(byKey.message, byPassword.message))
        assertFalse(FillVault.isOpen("one"))
    }

    @Test fun followsTheVaultWhileTheAppChangesIt() {
        open()
        assertNotNull(password())
        write(record(id, login.getString("envelope"), "{}"))
        assertNull("two versions wait for a decision", password())
        write(record(id, login.getString("envelope")))
        assertNotNull(password())
        write(record("f".repeat(32), login.getString("envelope")))
        assertNull("an envelope of another record", FillVault.login(context, "one", "f".repeat(32)))
        write(change("records", listOf("one", id), null))
        assertNull("deleted", password())
        write(change("vaults", listOf("one"), null))
        assertThrows(VaultDatabaseException::class.java) { FillVault.find(context, "one") }
        assertTrue(FillVault.replacesCopy(context, "one"))
    }

    @Test fun everyLockClosesIt() {
        for (lock in listOf<() -> Unit>({ FillMemory.clear() }, { FillMemory.beginSnapshot(context) }, { NativeVault.clear(context) }, { FillVault.lock() })) {
            open()
            lock()
            assertFalse(FillVault.isOpen("one"))
            assertNull(password())
        }
    }

    @Test fun aLockWhileItOpensWins() {
        val begun = FillVault.begin()
        val core = byDevice()
        FillMemory.clear()
        assertFalse(FillVault.open(context, "one", core, begun))
        assertThrows(VaultCoreException::class.java) { core.openRecord(id, login.getString("envelope")) }
        assertFalse(FillVault.isOpen("one"))
    }

    /** When no lock is running any more, a vault that looks open must give its logins. */
    @Test fun aLockNeverClosesAVaultThatOpensAfterIt() {
        repeat(300) {
            val locks = List(3) { thread { FillVault.lock() } }
            val begun = FillVault.begin()
            try { FillVault.open(context, "one", byDevice(), begun) } catch (error: VaultCoreException) { assertEquals("vault is locked", error.message) }
            locks.forEach(Thread::join)
            if (FillVault.isOpen("one")) assertNotNull("round $it", password())
        }
    }

    @Test fun aVaultThatTheCoreClosedDoesNotLookOpen() {
        open()
        VaultCore.closeAll()
        assertNull(password())
        assertFalse(FillVault.isOpen("one"))
    }

    /** The copy would open with the screen lock of the phone, so it must not take the place of a lost database. */
    @Test fun aLostDatabaseNeverLeadsToTheCopy() {
        val copyRow = JSONArray().put(JSONObject().put("id", id).put("password", "old"))
        assertTrue(FillMemory.put(context, "one", copyRow, FillMemory.beginSnapshot(context)))
        database.close()
        assertTrue(database.file.delete())
        assertThrows(VaultDatabaseException::class.java) { FillVault.find(context, "one") }
        assertFalse(FillVault.isUnlocked(context, "one"))
        assertFalse(database.file.exists())
    }

    @Test fun theCopyThatRunsOutLeavesTheVaultOpen() {
        open()
        assertThrows(Exception::class.java) { FillMemory.requireAuthorization("one") }
        assertNotNull(password())
    }

    @Test fun locksReadsAndWritesAtTheSameTimeAreSafe() {
        val problem = AtomicReference<Throwable>()
        val start = CountDownLatch(1)
        fun run(times: Int, work: (Int) -> Unit) = thread {
            start.await()
            try { repeat(times, work) } catch (error: Throwable) { problem.compareAndSet(null, error) }
        }
        val threads = List(3) {
            run(200) { password()?.let { found -> assertEquals(expected.getString("password"), found) } }
        } + run(40) { FillMemory.clear() } + run(20) { write(record("a$it", login.getString("envelope"))) } + run(40) {
            val begun = FillVault.begin()
            try { FillVault.open(context, "one", byDevice(), begun) } catch (error: VaultCoreException) { assertEquals("vault is locked", error.message) }
        }
        start.countDown()
        threads.forEach { it.join(60_000); assertFalse(it.isAlive) }
        problem.get()?.let { throw it }
        val readable = password() != null
        assertEquals("a closed vault looks open", readable, FillVault.isOpen("one"))
        FillVault.lock()
        assertNull(password())
    }

    /** The list has names only. A row of the copy is whole already, and stays as it is. */
    @Test fun aListOpensOnlyWhatIsChosen() {
        val vault = NativeVault(context)
        copy.edit().putString("profile", "one").commit()
        assertThrows(UserNotAuthenticatedException::class.java) { FillVault.rows(context, vault) }
        assertFalse(FillVault.isUnlocked(context, "one"))
        open()
        assertTrue(FillVault.isUnlocked(context, "one"))
        assertEquals(0, FillVault.rows(context, vault).length())
        val row = JSONObject().put("id", id).put("title", "Example").put("sealed", true)
        assertEquals(expected.getString("password"), FillVault.complete(context, "one", row)!!.getString("password"))
        FillVault.lock()
        assertNull(FillVault.complete(context, "one", row))
        row.remove("sealed")
        assertEquals(row, FillVault.complete(context, "one", row))
    }

    @Test fun aVaultWithoutTheDatabaseKeepsToTheCopy() {
        database.forget(context)
        assertNull(FillVault.find(context, "one"))
        assertFalse(database.file.exists())
    }
}
