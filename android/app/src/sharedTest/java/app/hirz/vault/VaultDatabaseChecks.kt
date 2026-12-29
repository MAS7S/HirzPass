package app.hirz.vault

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.res.XmlResourceParser
import android.database.DatabaseUtils
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.xmlpull.v1.XmlPullParser

/** Forgets everything, as in a new installation. Only for tests. */
fun VaultDatabase.forget(context: Context) = synchronized(this) {
    close()
    file.parentFile!!.listFiles { found -> found.name.startsWith(file.name) }!!.forEach { assertTrue(it.delete()) }
    context.getSharedPreferences(VaultDatabase.NOTES, Context.MODE_PRIVATE).edit().clear().commit()
}

/** The database of the vaults, on the computer and on a phone. The rows are made up. */
abstract class VaultDatabaseChecks {
    abstract val context: Context
    private val notes get() = context.getSharedPreferences(VaultDatabase.NOTES, Context.MODE_PRIVATE)
    private val opened = mutableListOf<VaultDatabase>()
    private val page = Any()

    /** Another start of the app. */
    private fun start(mode: String = "move", version: Int = 1): VaultDatabase {
        opened.forEach { it.close() }
        return VaultDatabase(context, mode, version).also { opened += it }
    }

    @Before @After fun empty() { start().forget(context) }

    private fun row(vararg columns: Any?) = JSONArray(columns.map { it ?: JSONObject.NULL })
    private fun change(name: String, keys: Int, row: JSONArray) = JSONArray().put(name).put(JSONArray((0 until keys).map(row::get))).put(row)
    private fun vault(id: String, data: String = "{\"id\":\"$id\"}") = change("vaults", 1, row(id, "vault", null, null, data))
    private fun record(id: String, revision: Int = 1, text: String = "{}") = change("records", 2, row("one", id, revision, text, null, null, null))
    private fun waiting(id: String, revision: Int) = change("outbox", 3, row("one", id, revision, "{}", "null", null))
    private fun changes(vararg all: JSONArray) = JSONArray(all.toList())
    private fun counts(vaults: Int, records: Int, outbox: Int) = JSONObject().put("vaults", vaults).put("records", records).put("outbox", outbox)
    private fun VaultDatabase.role(mayMove: Boolean = true, by: Any = page) = open(by, mayMove).getString("role")
    private fun VaultDatabase.rows(name: String, profile: String? = null) = load(name, profile, 0).getJSONArray("rows")
    private fun failsToOpen(database: VaultDatabase) = assertThrows(Exception::class.java) { database.open(page, true) }

    private fun moved(vararg more: JSONArray): VaultDatabase = start().also {
        val token = it.open(page, true).getString("token")
        it.stage(token, changes(vault("one"), *more))
        it.finishMove(token, counts(1, more.count { row -> row.getString(0) == "records" }, more.count { row -> row.getString(0) == "outbox" }))
    }

    @Test fun androidNeverBacksItUp() {
        assertEquals(0, context.applicationInfo.flags and ApplicationInfo.FLAG_ALLOW_BACKUP)
        val file = moved().file
        assertTrue(file.exists())
        assertEquals(context.noBackupFilesDir.canonicalFile, file.canonicalFile.parentFile)
        // The rules leave out every place where an app can keep something, in every part that they have.
        val places = setOf("root", "file", "database", "sharedpref", "external")
        assertEquals(mapOf("full-backup-content" to places), excluded(context.resources.getXml(R.xml.backup_rules)))
        assertEquals(mapOf("cloud-backup" to places, "device-transfer" to places), excluded(context.resources.getXml(R.xml.data_extraction_rules)))
    }

    private fun excluded(rules: XmlResourceParser): Map<String, Set<String>> = rules.use {
        val found = HashMap<String, MutableSet<String>>()
        val open = ArrayDeque<String>()
        while (it.next() != XmlPullParser.END_DOCUMENT) when (it.eventType) {
            XmlPullParser.START_TAG -> {
                assertFalse(it.name == "include")
                if (it.name == "exclude") {
                    assertEquals(".", it.getAttributeValue(null, "path"))
                    found.getOrPut(open.last()) { HashSet() } += it.getAttributeValue(null, "domain")
                }
                open.addLast(it.name)
            }
            XmlPullParser.END_TAG -> open.removeLast()
        }
        found
    }

    @Test fun writesSafely() {
        val db = moved().db()
        for ((name, expected) in listOf("journal_mode" to "truncate", "synchronous" to "2", "secure_delete" to "1")) {
            assertEquals(name, expected, DatabaseUtils.stringForQuery(db, "PRAGMA $name", null))
        }
    }

    @Test fun usesIndexedDbUntilTheMoveIsDone() {
        assertEquals("indexeddb", start("off").role())
        assertFalse(start("off").file.exists())
        assertEquals("indexeddb", start().role(mayMove = false))
        val database = start()
        val opening = database.open(page, true)
        assertEquals(listOf("move", "password-vault"), listOf("role", "database").map(opening::getString))
        assertThrows(VaultDatabaseException::class.java) { database.revision() }
        val token = opening.getString("token")
        database.stage(token, changes(vault("one"), record("a"), record("b"), waiting("a", 2), waiting("a", 10)))
        val staged = database.staged(token, 0)
        assertEquals(5, staged.getJSONArray("rows").length())
        assertFalse(database.staged(token, staged.getLong("after")).getBoolean("more"))
        for (wrong in listOf(counts(1, 1, 2), counts(2, 2, 2), counts(1, 2, 3))) {
            assertThrows(VaultDatabaseException::class.java) { database.finishMove(token, wrong) }
        }
        assertEquals("indexeddb", database.role(mayMove = false))
        assertThrows(VaultDatabaseException::class.java) { database.finishMove(token, counts(1, 2, 2)) }

        val again = start().open(page, true).getString("token")
        opened.last().stage(again, changes(vault("one"), record("b"), record("a"), waiting("a", 10), waiting("a", 2)))
        opened.last().finishMove(again, counts(1, 2, 2))
        for (mode in listOf("move", "off")) {
            val later = start(mode)
            assertEquals("native", later.role())
            assertEquals(listOf("a", "b"), later.rows("records", "one").let { rows -> List(rows.length()) { rows.getJSONArray(it).getString(1) } })
            assertEquals(listOf(2, 10), later.rows("outbox", "one").let { rows -> List(rows.length()) { rows.getJSONArray(it).getInt(2) } })
            assertEquals(0, later.rows("records", "two").length())
        }
    }

    @Test fun onlyOnePageMoves() {
        val database = start()
        val (other, third) = listOf(Any(), Any())
        val token = database.open(page, true).getString("token")
        database.stage(token, changes(vault("one")))
        // Another window opens and may write to IndexedDB from now on.
        assertEquals("indexeddb", database.role(by = other))
        assertThrows(VaultDatabaseException::class.java) { database.finishMove(token, counts(1, 0, 0)) }
        assertEquals("indexeddb", database.role())
        database.leave(page)
        assertEquals("indexeddb", database.role(by = third))
        database.leave(third)
        assertEquals("move", database.role(by = other))
        // The same page was loaded again.
        val last = database.open(other, true).getString("token")
        database.finishMove(last, counts(0, 0, 0))
        assertEquals("native", database.role())
    }

    @Test fun savesAllOrNothing() {
        val database = moved(record("a"))
        val base = database.revision()
        assertTrue(database.apply(base, changes(record("a", 2), record("b"), waiting("b", 1)), null).getBoolean("saved"))
        // The other window still has the rows of before.
        assertFalse(database.apply(base, changes(record("c")), null).getBoolean("saved"))
        assertEquals(2, database.rows("records", "one").length())
        assertThrows(VaultDatabaseException::class.java) {
            database.apply(base + 1, changes(record("c"), JSONArray().put("records").put(row("one")).put(row("one", "d"))), null)
        }
        assertThrows(VaultDatabaseException::class.java) { database.apply(base + 1, changes(record("c"), change("meta", 1, row("x"))), null) }
        assertThrows(VaultDatabaseException::class.java) { database.apply(base + 1, changes(change("records", 2, row("one", "d", 1.5, "{}", null, null, null))), null) }
        assertEquals(base + 1, database.revision())

        val token = database.begin(page)
        database.stage(token, changes(record("c"), JSONArray().put("records").put(row("one", "a")).put(JSONObject.NULL)))
        database.stage(token, changes(record("d")))
        assertFalse(database.apply(base, null, token).getBoolean("saved"))
        assertThrows(VaultDatabaseException::class.java) { database.apply(base + 1, null, token) }
        val next = database.begin(page)
        database.stage(next, changes(record("c"), JSONArray().put("records").put(row("one", "a")).put(JSONObject.NULL)))
        assertTrue(database.apply(base + 1, null, next).getBoolean("saved"))
        assertEquals(listOf("b", "c"), database.rows("records").let { rows -> List(rows.length()) { rows.getJSONArray(it).getString(1) } })
        assertEquals(0L, DatabaseUtils.queryNumEntries(database.db(), "staged"))
    }

    @Test fun aFullPhoneChangesNothing() {
        fun fill(database: VaultDatabase) = database.db().let { db ->
            val pages = DatabaseUtils.longForQuery(db, "PRAGMA page_count", null)
            DatabaseUtils.longForQuery(db, "PRAGMA max_page_count = $pages", null)
        }
        val large = "x".repeat(20_000)
        val database = start()
        val token = database.open(page, true).getString("token")
        database.stage(token, changes(vault("one"), *Array(20) { record("r$it", text = large) }))
        fill(database)
        assertThrows(Exception::class.java) { database.finishMove(token, counts(1, 20, 0)) }
        assertEquals("indexeddb", database.role(mayMove = false))
        assertEquals("indexeddb", start("off").role())

        val later = moved(record("a"))
        val base = later.revision()
        fill(later)
        assertThrows(Exception::class.java) { later.apply(base, changes(record("a", 2), *Array(20) { record("r$it", text = large) }), null) }
        assertEquals(base, later.revision())
        assertEquals(1, later.rows("records").getJSONArray(0).getInt(2))
        assertEquals("native", start().role())
    }

    @Test fun neverGoesBackToTheOldCopyByItself() {
        val file = moved(record("a")).file
        start().close()
        val saved = file.readBytes()
        val damaged = saved.copyOf().also { it.fill(7, 0, it.size) }
        file.writeBytes(damaged)
        failsToOpen(start())
        failsToOpen(start("off"))
        opened.last().close()
        assertArrayEquals("the damaged file is still there", damaged, file.readBytes())
        assertTrue(file.delete())
        failsToOpen(start())
        opened.last().close()
        file.writeBytes(saved)
        val repaired = start()
        assertEquals("native", repaired.role())
        assertEquals(1, repaired.rows("records").length())
    }

    @Test fun aDamagedFileBeforeTheMoveIsReplaced() {
        val database = start()
        database.open(page, true)
        database.close()
        database.file.writeBytes(ByteArray(9000) { 7 })
        assertEquals("indexeddb", start("off").role())
        assertEquals("move", start().role())
    }

    /** The app ended at each point between the note outside the database and the change inside. */
    @Test fun knowsWhereAnInterruptedMoveEnded() {
        fun note(state: String?) = assertTrue(notes.edit().putString("state", state).commit())
        start().open(page, true)
        note("switching")
        assertEquals("indexeddb", start("off").role())
        assertEquals("move", start().role())

        moved()
        for (state in listOf("switching", "returning", null)) {
            note(state)
            assertEquals("native", start().role())
            assertEquals("active", notes.getString("state", null))
        }
        val back = start("back")
        val opening = back.open(page, true)
        assertEquals("back", opening.getString("role"))
        assertThrows(VaultDatabaseException::class.java) { back.finishBack(opening.getString("token"), back.revision() + 1) }
        assertEquals("native", back.role(mayMove = false))
        val again = back.open(page, true)
        back.finishBack(again.getString("token"), back.revision())
        note("returning")
        val after = start("off").open(page, true)
        assertEquals(listOf("indexeddb", "password-vault-returned"), listOf("role", "database").map(after::getString))
        assertEquals("[\"password-vault\"]", after.getJSONArray("old").toString())
        assertEquals(1L, DatabaseUtils.queryNumEntries(opened.last().db(), "vaults"))
        opened.last().discard()
        assertEquals(0L, DatabaseUtils.queryNumEntries(opened.last().db(), "vaults"))
    }

    @Test fun stopsAfterSomeFailedMoves() {
        repeat(5) { assertEquals("move", start().role()) }
        assertEquals("indexeddb", start().role())
        assertEquals("move", start(version = 2).role())
    }

    @Test fun nothingStaysOfADeletedVault() {
        val secret = "sealed-text-that-must-go"
        val database = moved(record("a", text = "\"" + secret.repeat(400) + "\""))
        fun isInFile(): Boolean {
            database.close()
            return database.file.parentFile!!.listFiles { found: File -> found.name.startsWith("vaults.db") }!!
                .any { secret in it.readBytes().toString(Charsets.ISO_8859_1) }
        }
        assertTrue(isInFile())
        assertTrue(database.apply(database.revision(), changes(JSONArray().put("records").put(row("one", "a")).put(JSONObject.NULL)), null).getBoolean("saved"))
        assertFalse(isInFile())
    }

    @Test fun manyThreadsLoseNoChange() {
        val database = moved()
        val saved = AtomicInteger()
        val ready = CountDownLatch(4)
        val threads = List(4) { number ->
            Thread {
                ready.countDown()
                ready.await()
                for (at in 0 until 10) while (!database.apply(database.revision(), changes(record("$number-$at")), null).getBoolean("saved")) Thread.yield()
                saved.incrementAndGet()
            }.apply { start() }
        }
        threads.forEach { it.join(60_000) }
        assertEquals(4, saved.get())
        assertEquals(40, database.rows("records").length())
    }
}
