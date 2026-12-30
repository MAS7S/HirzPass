package app.hirz.vault

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.res.XmlResourceParser
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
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
    private fun VaultDatabase.rows(name: String, profile: String? = null) = sent(load(name, profile, 0)).getJSONArray("rows")
    /** An answer as the page gets it. */
    private fun sent(answer: JSONObject) = JSONObject(answer.toString())
    private fun failsToOpen(database: VaultDatabase) = assertThrows(Exception::class.java) { database.open(page, true) }

    private fun moved(vararg more: JSONArray): VaultDatabase = start().also {
        val token = it.open(page, true).getString("token")
        it.stage(token, changes(vault("one"), *more))
        it.finishMove(token, counts(1, more.count { row -> row.getString(0) == "records" }, more.count { row -> row.getString(0) == "outbox" }))
    }

    /** Autofill can start before the app, with whatever it finds. */
    @Test fun readingForAutofillChangesNothing() {
        val sign = File(moved(record("a")).file.path + ".place")
        fun files() = start().file.parentFile!!.listFiles { found -> found.name.startsWith(start().file.name) && !found.name.endsWith("-journal") }!!
            .associate { it.name to it.readBytes().toList() } to notes.all.toMap()
        fun unchanged(work: (VaultDatabase) -> Unit) {
            val before = files()
            work(start())
            assertEquals(before, files())
        }
        unchanged {
            assertEquals("{}", it.saved("records", "one", "a")!!.getString(3))
            assertEquals(null, it.saved("records", "one", "b"))
            assertTrue(it.holdsVaults())
        }
        // Lost notes: the app writes them again, autofill does not.
        notes.edit().clear().commit()
        assertTrue(sign.delete())
        unchanged { assertTrue(it.holdsVaults()) }
        // A damaged or empty file, before the app has moved and after.
        for (content in listOf(ByteArray(0), ByteArray(8192) { 7 })) {
            start().file.writeBytes(content)
            notes.edit().clear().commit()
            unchanged { assertFalse(it.holdsVaults()) }
            notes.edit().putString("state", "active").commit()
            unchanged { assertThrows(Exception::class.java) { it.saved("records", "one", "a") } }
        }
        assertTrue(start().file.delete())
        unchanged { assertThrows(VaultDatabaseException::class.java) { it.holdsVaults() } }
        notes.edit().clear().commit()
        unchanged { assertFalse(it.holdsVaults()) }
    }

    private fun VaultDatabase.addNew(id: String = "new", profile: String = "one", unchanged: (JSONArray) -> Boolean = { true }, verify: (String) -> Unit = {}) =
        add(profile, id, "{\"revision\":1}", unchanged, verify)

    /** The same rows that `commit` in vault-store.js makes of a new record. An open page must notice them. */
    @Test fun aRecordFromOutsideTheAppIsSavedWithItsChange() {
        val database = moved(record("a"))
        val base = database.revision()
        val seen = mutableListOf<String>()
        database.addNew(unchanged = { it.getString(0) == "one" }) { seen += it }
        val envelope = "{\"revision\":1}"
        assertEquals("before it is saved for good, and from the file after that", listOf(envelope, envelope), seen)
        assertEquals(row("one", "new", 1, envelope, null, null, null).toString(), database.saved("records", "one", "new").toString())
        assertEquals(listOf(row("one", "new", 1, envelope, null, null)).toString(), database.rows("outbox").toString())
        assertEquals(base + 1, database.revision())
        // The page still holds the rows from before, so it has to load them again first.
        assertFalse(database.apply(base, changes(record("a", 2)), null).getBoolean("saved"))
        assertEquals(2, database.rows("records").length())
        assertEquals(envelope, start("off").saved("records", "one", "new")!!.getString(3))
    }

    @Test fun aRecordFromOutsideTheAppChangesNothingWhenItIsRefused() {
        val database = moved(record("a"), waiting("b", 1))
        val before = listOf("vaults", "records", "outbox").map { database.rows(it).toString() } + database.revision()
        for (refused in listOf<() -> Unit>(
            { database.addNew(profile = "two") },
            { database.addNew("a") },
            { database.addNew("b") },
            { database.addNew(unchanged = { false }) },
            { database.addNew { throw VaultCoreException("cannot be opened") } },
            { DatabaseUtils.longForQuery(database.db(), "PRAGMA max_page_count = 1", null); database.add("one", "large", "x".repeat(200_000), { true }) {} },
        )) {
            assertThrows(Exception::class.java) { refused() }
            assertEquals(before, listOf("vaults", "records", "outbox").map { database.rows(it).toString() } + database.revision())
        }
    }

    /** Nobody was told that it is saved, so it must not turn up later. */
    @Test fun aRecordThatCannotBeReadFromTheFileGoesAgain() {
        val database = moved(record("a"))
        val before = listOf("vaults", "records", "outbox").map { database.rows(it).toString() }
        val base = database.revision()
        var reads = 0
        assertThrows(VaultCoreException::class.java) { database.addNew { if (++reads == 2) throw VaultCoreException("cannot be opened") } }
        assertEquals(2, reads)
        assertEquals(before, listOf("vaults", "records", "outbox").map { database.rows(it).toString() })
        assertFalse("an open page loads its rows again", database.apply(base, changes(record("a", 2)), null).getBoolean("saved"))
        database.addNew()
        assertEquals(2, database.rows("records").length())
        assertEquals(1, database.rows("outbox").length())
    }

    @Test fun aRecordFromOutsideTheAppNeedsTheVaultsHere() {
        val empty = start()
        assertThrows(VaultDatabaseException::class.java) { empty.addNew() }
        assertFalse(empty.file.exists())
        // While the page moves the vaults here, they are still in the old place.
        val moving = start()
        moving.stage(moving.open(page, true).getString("token"), changes(vault("one")))
        assertThrows(VaultDatabaseException::class.java) { moving.addNew() }
        start().forget(context)
        val back = returned()
        assertThrows(VaultDatabaseException::class.java) { back.addNew() }
    }

    /** The way back copies the rows of one revision, so one that came later must not get lost. */
    @Test fun aRecordFromOutsideTheAppStopsAWayBackThatMissedIt() {
        moved(record("a"))
        val database = start("back")
        val token = database.open(page, true).getString("token")
        val copied = database.revision()
        database.addNew()
        assertThrows(VaultDatabaseException::class.java) { database.finishBack(token, copied) }
        assertEquals("back", start("back").role())
        assertEquals(2, opened.last().rows("records").length())
    }

    /** Android can stop the app at any moment. Autofill must work at the next touch, with all or nothing of the change. */
    @Test fun aChangeThatEndedInTheMiddleIsTakenBackAlsoForAutofill() {
        val file = moved(record("a", text = "x".repeat(9000))).file
        val journal = File("${file.path}-journal")
        opened.last().close()
        val (half, undo) = SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            db.rawQuery("PRAGMA journal_mode = TRUNCATE", null).use { it.moveToFirst() }
            db.rawQuery("PRAGMA cache_size = 1", null).use { it.moveToFirst() }
            db.execSQL("BEGIN IMMEDIATE")
            db.execSQL("UPDATE records SET envelope = 'half'")
            for (at in 0 until 60) db.execSQL("INSERT INTO records VALUES ('one', 'new$at', 1, '${"y".repeat(3000)}', NULL, NULL, NULL, 9)")
            (file.readBytes() to journal.readBytes()).also { db.execSQL("ROLLBACK") }
        }
        assertTrue(undo.isNotEmpty())
        fun kill() {
            opened.last().close()
            file.writeBytes(half)
            journal.writeBytes(undo)
        }
        kill()
        assertEquals("x".repeat(9000), start("off").saved("records", "one", "a")!!.getString(3))
        assertEquals(1, opened.last().rows("records").length())
        kill()
        start("off").addNew()
        assertEquals(2, opened.last().rows("records").length())
        assertEquals("ok", DatabaseUtils.stringForQuery(opened.last().db(), "PRAGMA integrity_check", null))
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
        assertFalse("an empty file in place of the lost one", file.exists())
        file.writeBytes(saved)
        val repaired = start()
        assertEquals("native", repaired.role())
        assertEquals(1, repaired.rows("records").length())
    }

    /** Nobody knows then whether the copy in IndexedDB has everything. */
    @Test fun neverUsesACopyWhenTheWayBackIsNotCertain() {
        val file = moved(record("a")).file
        start().close()
        val saved = file.readBytes()
        val damaged = ByteArray(saved.size) { 7 }
        assertTrue(notes.edit().putString("state", "returning").commit())
        file.writeBytes(damaged)
        for (mode in listOf("back", "off")) {
            failsToOpen(start(mode))
            opened.last().close()
            assertArrayEquals("the damaged file is still there", damaged, file.readBytes())
        }
        assertTrue(file.delete())
        failsToOpen(start("off"))
        assertFalse(file.exists())
        assertEquals("returning", notes.getString("state", null))
        file.writeBytes(saved)
        assertEquals("native", start("off").role())
        assertEquals(1, opened.last().rows("records").length())
    }

    @Test fun aDamagedFileBeforeTheMoveIsReplaced() {
        val database = start()
        database.open(page, true)
        database.close()
        database.file.writeBytes(ByteArray(9000) { 7 })
        assertEquals("indexeddb", start("off").role())
        assertEquals(9000L, File("${database.file.path}.damaged").length())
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
        // A note that this version cannot read must not stop the app.
        for (note in listOf("", "1", "1:", "1:x", "1:99999999999", "x:5", ":")) {
            assertTrue(notes.edit().putString("attempts", note).commit())
            assertEquals(note, "move", start().role())
            assertEquals("1:1", notes.getString("attempts", null))
        }
    }

    /** `load` writes its text itself. The page must read exactly what was saved. */
    @Test fun loadsEveryCharacterAsItWasSaved() {
        val characters = (0..0xffff).filter { it !in 0xd800..0xdfff && it != 0 }.map(Int::toChar).joinToString("")
        val texts = listOf("", "\"", "\\", "\\\"\\", "\n", "a\"", "\"a", "\\u0041", "{\"a\":\"\\\"\"}", "\u2028\ud83d\udd10", characters)
        val database = moved(*texts.mapIndexed { at, text -> record("$at-$text".take(9), at, text) }.toTypedArray())
        val expected = database.db().rawQuery("SELECT id, revision, envelope FROM records ORDER BY id", null).use {
            buildList { while (it.moveToNext()) add(listOf(it.getString(0), it.getInt(1), it.getString(2))) }
        }
        assertEquals(texts.toSet(), expected.map { it[2] }.toSet())
        val rows = database.rows("records", "one")
        assertEquals(expected, List(rows.length()) { at -> rows.getJSONArray(at).let { listOf(it.getString(1), it.getInt(2), it.getString(3)) } })
        assertEquals("[\"one\",\"0-\",0,\"\",null,null,null]", rows.getJSONArray(0).toString())
        val answer = database.load("records", "one", 0)
        assertTrue("the fast way", answer.get("rows") is Number)
        assertTrue(answer.toString().all { it >= ' ' })
        assertEquals("[]", database.rows("records", "two").toString())
    }

    @Test fun loadsALargeVaultInParts() {
        val large = "x".repeat(30_000)
        val all = List(1_100) { "%04d".format(it) }
        val database = moved(*all.map { record(it, text = if (it < "0100") large else "{}") }.toTypedArray())
        for (prepare in listOf(false, true)) {
            val found = ArrayList<String>()
            val parts = ArrayList<Int>()
            do {
                val part = sent(database.load("records", "one", found.size))
                if (prepare) database.prepareNext()
                val rows = part.getJSONArray("rows")
                for (at in 0 until rows.length()) found += rows.getJSONArray(at).getString(1)
                parts += rows.length()
            } while (part.getBoolean("more"))
            assertEquals(all, found)
            assertTrue("$parts", parts.first() in 30..40 && 500 in parts)
        }
    }

    @Test fun neverGivesAPreparedPartThatIsOldOrOfAnotherPlace() {
        val large = "x".repeat(30_000)
        val database = moved(*Array(100) { record("%04d".format(it), text = large) })
        fun first() = database.load("records", "one", 0).let { sent(it).getJSONArray("rows").length() }.also { database.prepareNext() }
        fun JSONObject.ids() = sent(this).getJSONArray("rows").let { rows -> List(rows.length()) { rows.getJSONArray(it).getString(1) } }

        val from = first()
        assertEquals("%04d".format(from), database.load("records", "one", from).ids().first())
        first()
        assertEquals("%04d".format(from + 1), database.load("records", "one", from + 1).ids().first())
        first()
        assertEquals(0, database.load("records", "two", from).ids().size)
        first()
        assertEquals(0, database.load("outbox", "one", from).ids().size)
        first()
        val base = database.revision()
        assertTrue(database.apply(base, changes(record("%04d".format(from), 2, "{}")), null).getBoolean("saved"))
        val later = sent(database.load("records", "one", from))
        assertEquals(base + 1, later.getLong("revision"))
        assertEquals(2, later.getJSONArray("rows").getJSONArray(0).getInt(2))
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

    private fun sign() = File("${opened.last().file.path}.place").let { if (it.exists()) it.readText() else null }
    private fun loseNotes() { opened.forEach { it.close() }; assertTrue(notes.edit().clear().commit()) }
    private fun returned(): VaultDatabase {
        moved(record("a"))
        val database = start("back")
        database.finishBack(database.open(page, true).getString("token"), database.revision())
        return database
    }

    @Test fun findsTheVaultsWithoutItsNotes() {
        val file = moved(record("a")).file
        assertEquals("active", sign())
        loseNotes()
        assertEquals("native", start("off").role())
        assertEquals("active", notes.getString("state", null))
        // The sign of an app that moved before there was one.
        assertTrue(File("${file.path}.place").delete())
        assertEquals("native", start("off").role())
        assertEquals("active", sign())

        loseNotes()
        val saved = file.readBytes()
        for (problem in listOf(ByteArray(saved.size) { 7 }, ByteArray(0))) {
            file.writeBytes(problem)
            failsToOpen(start())
            opened.last().close()
            assertTrue(file.exists())
        }
        assertTrue(file.delete())
        failsToOpen(start())
        assertFalse(file.exists())
        file.writeBytes(saved)
        assertEquals("native", start("off").role())
        assertEquals(1, opened.last().rows("records").length())
    }

    /** For example another program that holds the file for a moment. */
    @Test fun aPassingProblemDeletesNothing() {
        fun whileLocked(file: File, work: () -> Unit) = SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use {
            it.execSQL("BEGIN EXCLUSIVE")
            try { work() } finally { it.execSQL("ROLLBACK") }
        }
        val file = moved(record("a")).file
        loseNotes()
        whileLocked(file) { failsToOpen(start("off")) }
        assertEquals("native", start("off").role())
        assertEquals(1, opened.last().rows("records").length())

        start().forget(context)
        start().open(page, true).getString("token").let { opened.last().stage(it, changes(vault("one"))) }
        opened.last().close()
        whileLocked(file) { assertEquals("indexeddb", start("off").role()) }
        assertTrue(file.exists())
        assertFalse(File("${file.path}.damaged").exists())
        assertEquals("move", start().role())
    }

    @Test fun anEmptyFileIsNoFinishedWayBack() {
        val file = moved(record("a")).file
        opened.last().close()
        assertTrue(notes.edit().putString("state", "returning").commit())
        file.writeBytes(ByteArray(0))
        failsToOpen(start("off"))
        assertEquals("returning", notes.getString("state", null))
    }

    @Test fun findsTheReturnedVaultsWithoutItsNotes() {
        val file = returned().file
        fun place() = start("off").open(page, true).let { opening -> listOf("role", "database").map(opening::getString) }
        val expected = listOf("indexeddb", "password-vault-returned")
        for (sign in listOf("returned", "active")) {
            // The second one: the app ended before it could change the sign.
            loseNotes()
            File("${file.path}.place").writeText(sign)
            assertEquals(expected, place())
            assertEquals("returned", sign())
        }
        loseNotes()
        assertTrue(file.delete())
        assertEquals(expected, place())
        val again = start()
        val token = again.open(page, true).getString("token")
        again.stage(token, changes(vault("two")))
        again.finishMove(token, counts(1, 0, 0))
        assertEquals("active", sign())
        loseNotes()
        assertEquals("native", start("off").role())
    }

    @Test fun discardLeavesNoRowsOnTheirWay() {
        val database = returned()
        database.db().execSQL("INSERT INTO staged (token, store, key, row) VALUES ('gone', 'vaults', '[\"one\"]', '[]')")
        database.discard()
        for (name in listOf("vaults", "records", "outbox", "staged")) assertEquals(name, 0L, DatabaseUtils.queryNumEntries(database.db(), name))
    }

    @Test fun refusesWhatIsNoRow() {
        val database = moved(record("a"))
        val base = database.revision()
        val token = database.begin(page)
        for (wrong in listOf("bad", 1, JSONObject())) {
            val change = JSONArray().put("records").put(row("one", "a")).put(wrong)
            assertThrows(VaultDatabaseException::class.java) { database.apply(base, changes(change), null) }
            assertThrows(VaultDatabaseException::class.java) { database.stage(token, changes(change)) }
        }
        assertThrows(VaultDatabaseException::class.java) { database.apply(base, changes(JSONArray().put("records").put(row("one", "a"))), null) }
        // Android could save this row, but never read it again.
        for (text in listOf("x".repeat(1_600_000), "\u20ac".repeat(600_000))) {
            assertThrows(VaultDatabaseException::class.java) { database.apply(base, changes(record("b", text = text)), null) }
            assertThrows(VaultDatabaseException::class.java) { database.stage(token, changes(record("b", text = text))) }
        }
        assertEquals(base, database.revision())
        assertTrue(database.apply(base, changes(record("b", text = "x".repeat(1_500_000))), null).getBoolean("saved"))
        assertEquals(2, database.rows("records").length())
    }

    @Test fun aWindowThatEndsAMoveUsesUpNoTry() {
        val other = Any()
        repeat(8) {
            val database = start()
            assertEquals("move", database.role())
            assertEquals("indexeddb", database.role(by = other))
        }
        repeat(5) { assertEquals("move", start().role()) }
        assertEquals("indexeddb", start().role())
    }

    @Test fun writesHalfOfAPairAsAnEscape() {
        val texts = listOf("\ud83d", "\udd10", "a\ud83db", "\udd10\ud83d", "\ud83d\ud83d\udd10", "\u0000", "\ud83d\udd10")
        val rows = JsonText.Rows()
        texts.forEach(rows::put)
        rows.endRow()
        val text = rows.json().toString()
        assertEquals(texts, JSONArray(text).getJSONArray(0).let { row -> List(row.length(), row::getString) })
        assertEquals(text, text.toByteArray().toString(Charsets.UTF_8))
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
