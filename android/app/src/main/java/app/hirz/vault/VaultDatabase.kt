package app.hirz.vault

import android.content.Context
import android.content.SharedPreferences
import android.database.Cursor
import android.database.DatabaseErrorHandler
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.database.sqlite.SQLiteOpenHelper
import android.database.sqlite.SQLiteStatement
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/** The saved vaults cannot be used as they are. Nothing was changed or deleted. */
class VaultDatabaseException(message: String) : Exception(message)

/**
 * A change from the outbox, as the page saved it. [header] is the one of its vault, and [parent] the version before it.
 * [further]: its cloud vault is not the first one of the account, as web/src/sync/place.js says.
 */
internal class WaitingChange(
    val profile: String, val id: String, val header: JSONObject, val envelope: JSONObject, val parent: JSONObject?, val further: Boolean,
) {
    val revision get() = envelope.getLong("revision")
}

/**
 * The vaults of this phone in SQLite. It keeps the rows of web/src/storage/vault-store.js as text and never looks into
 * them: every secret in them is sealed, and only the shared vault core can open it.
 *
 * Until a page has moved them here, the vaults are in the IndexedDB of the WebView. `open` tells a page which of the two
 * to use. While one page moves them, no other page may be open: it would go on writing to the place they came from.
 *
 * There is one object for the whole app, because several windows of the app can be open at the same time.
 */
class VaultDatabase(context: Context, internal var mode: String, private val version: Int) {
    /** The first `keys` columns are the key. */
    private class Table(val keys: Int, vararg val columns: String)
    private class Token(val page: Any, val moves: Boolean)
    private data class Place(val name: String, val profile: String?, val from: Int)
    private class Part(val place: Place, val revision: Long, val answer: JSONObject, val following: Place?)

    // Android never backs up this folder, and the backup rules of the app leave out every other one too.
    val file = File(context.noBackupFilesDir, "vaults.db")
    private val notes: SharedPreferences = context.getSharedPreferences(NOTES, Context.MODE_PRIVATE)
    /** Says once more where the vaults are, in case the notes get lost. */
    private val signFile = AtomicFile(File("${file.path}.place"))
    private val pages = HashMap<Any, String>()
    private val tokens = HashMap<String, Token>()
    private var following: Place? = null
    private var prepared: Part? = null

    private val helper = object : SQLiteOpenHelper(context, file.path, null, 1, KeepDamagedFile) {
        init { setWriteAheadLoggingEnabled(false) }

        override fun onConfigure(db: SQLiteDatabase) = settings(db)

        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, " +
                "revision INTEGER NOT NULL, token TEXT, counts TEXT, moved INTEGER)")
            db.execSQL("INSERT INTO meta (id, state, revision) VALUES (1, '$WAITING', 0)")
            db.execSQL("CREATE TABLE vaults (id TEXT NOT NULL PRIMARY KEY, vault_id TEXT, owner TEXT, cloud TEXT, " +
                "data TEXT NOT NULL, changed INTEGER NOT NULL)")
            db.execSQL("CREATE TABLE records (profile TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER, envelope TEXT, " +
                "synced TEXT, conflict TEXT, rest TEXT, changed INTEGER NOT NULL, PRIMARY KEY (profile, id))")
            db.execSQL("CREATE TABLE outbox (profile TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, " +
                "envelope TEXT, parent TEXT, rest TEXT, changed INTEGER NOT NULL, PRIMARY KEY (profile, id, revision))")
            // Rows on their way in, before one transaction puts all of them in place. Without a row, the key is deleted.
            db.execSQL("CREATE TABLE staged (n INTEGER PRIMARY KEY, token TEXT NOT NULL, store TEXT NOT NULL, " +
                "key TEXT NOT NULL, row TEXT, UNIQUE (token, store, key))")
        }

        override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) = Unit
    }

    /**
     * Which place a page must use from now on: `native` or `indexeddb`. The page that gets `move` or `back` first copies
     * the vaults with the token, and asks again when that fails.
     */
    @Synchronized fun open(page: Any, mayMove: Boolean): JSONObject {
        leave(page)
        // A window that shows up during a move ends it. The page that was moving asks again and uses the old place.
        if (tokens.values.removeAll { it.moves }) forgetTry()
        val native = isNative()
        try { clearStaged() } catch (_: Exception) { /* For example a full phone. The vaults must open all the same. */ }
        val wanted = if (native) BACK else MOVE
        val moves = mayMove && mode == wanted && pages.isEmpty() && mayTry()
        pages[page] = if (moves) wanted else if (native) NATIVE else INDEXED_DB
        val source = notes.getString("database", null) ?: if (readSign() == RETURNED_HERE) RETURNED else FIRST
        // Also a way back that did not finish leaves a copy.
        if (moves && native) note("copied" to RETURNED)
        return JSONObject().put("role", pages[page]).put("database", source)
            .put("old", JSONArray(listOfNotNull(FIRST, notes.getString("copied", null)).filter { native || it != source }))
            .apply { if (moves) put("token", begin(page, true)).put("target", RETURNED) }
    }

    /** The page is gone, and so is everything that it had begun. */
    @Synchronized fun leave(page: Any) {
        pages.remove(page)
        tokens.values.removeAll { it.page === page }
    }

    /** For a change that is too large for one message: `stage` its parts, then `apply` it. */
    @Synchronized fun begin(page: Any, moves: Boolean = false): String {
        if (pages[page] == null) throw VaultDatabaseException("open first")
        return UUID.randomUUID().toString().also { tokens[it] = Token(page, moves) }
    }

    @Synchronized fun cancel(token: String) {
        tokens.remove(token)
        if (file.exists()) clearStaged()
    }

    /** Every change is `[table, key, row or null]`. */
    @Synchronized fun stage(token: String, changes: JSONArray) {
        live(token)
        write { db ->
            db.compileStatement("INSERT INTO staged (token, store, key, row) VALUES (?, ?, ?, ?)").use { insert ->
                for (at in 0 until changes.length()) {
                    val change = changes.getJSONArray(at)
                    table(change.getString(0))
                    bind(insert, 1, token)
                    bind(insert, 2, change.getString(0))
                    bind(insert, 3, change.getJSONArray(1).toString())
                    bind(insert, 4, rowOf(change)?.toString()?.also { checkSize(listOf(it)) })
                    insert.executeInsert()
                }
            }
        }
    }

    /** The staged rows as they were saved, for the page that compares them with the place they came from. */
    @Synchronized fun staged(token: String, after: Long): JSONObject {
        live(token)
        val rows = JSONArray()
        var last = after
        var size = 0
        db().rawQuery("SELECT n, store, row FROM staged WHERE token = ? AND n > $after ORDER BY n LIMIT $PAGE_ROWS", arrayOf(token)).use {
            while (size < PAGE_SIZE && it.moveToNext()) {
                val text = it.getString(2) ?: throw VaultDatabaseException("a row is missing")
                rows.put(JSONArray().put(it.getString(1)).put(JSONArray(text)))
                last = it.getLong(0)
                size += text.length
            }
        }
        return JSONObject().put("rows", rows).put("after", last).put("more", rows.length() == PAGE_ROWS || size >= PAGE_SIZE)
    }

    /** Puts the staged vaults in place and makes this the only place that is used, all in one transaction. */
    @Synchronized fun finishMove(token: String, counts: JSONObject) {
        live(token, MOVE)
        note("state" to SWITCHING)
        write { db ->
            for (name in TABLES.keys) db.execSQL("DELETE FROM $name")
            val revision = revision(db) + 1
            putStaged(db, token, revision)
            // Read every row back, so a row that SQLite changed or lost stops the move.
            eachStaged(db, token) { name, key, row ->
                if (row == null || !same(row, find(db, name, key))) throw VaultDatabaseException("a row differs")
            }
            for (name in TABLES.keys) {
                if (DatabaseUtils.queryNumEntries(db, name) != counts.getLong(name)) throw VaultDatabaseException("a row is missing")
            }
            if (DatabaseUtils.stringForQuery(db, "PRAGMA integrity_check", null) != "ok") throw VaultDatabaseException("damaged")
            db.execSQL("UPDATE meta SET state = '$ACTIVE', revision = ?, token = ?, counts = ?, moved = ?",
                arrayOf<Any>(revision, token, counts.toString(), System.currentTimeMillis()))
            db.execSQL("DELETE FROM staged")
        }
        note("state" to ACTIVE, "attempts" to null)
        writeSign(ACTIVE)
        tokens.remove(token)
        pages.keys.forEach { pages[it] = NATIVE }
    }

    /** The page has copied everything of this revision back into IndexedDB, which is used again from now on. */
    @Synchronized fun finishBack(token: String, revision: Long) {
        live(token, BACK)
        note("state" to RETURNING)
        write { db ->
            if (state(db) != ACTIVE || revision(db) != revision) throw VaultDatabaseException("changed")
            db.execSQL("UPDATE meta SET state = '$RETURNED_HERE'")
        }
        isNative()
        note("attempts" to null)
        tokens.remove(token)
        pages.keys.forEach { pages[it] = INDEXED_DB }
    }

    /** Deletes what a finished way back left here. A page asks for it once it has opened the copy in IndexedDB. */
    @Synchronized fun discard() {
        if (!file.exists() || isNative()) return
        clearStaged()
        if (TABLES.keys.all { DatabaseUtils.queryNumEntries(db(), it) == 0L }) return
        write { db -> for (name in TABLES.keys) db.execSQL("DELETE FROM $name") }
    }

    /** Grows with every change, so a page knows whether the rows that it holds are the latest. */
    @Synchronized fun revision(): Long = active().let(::revision)

    /** Rows in the order of their keys, from the given place on, as many as fit in one message. */
    @Synchronized fun load(name: String, profile: String?, from: Int): JSONObject {
        val place = Place(name, profile, from)
        val revision = revision()
        val part = prepared?.takeIf { it.place == place && it.revision == revision } ?: read(place)
        prepared = null
        following = part.following
        return part.answer
    }

    /** Reads the part after the last one while that is on its way to the page, which asks for it next. */
    @Synchronized fun prepareNext() {
        val place = following ?: return
        following = null
        prepared = read(place)
    }

    private fun read(place: Place): Part {
        val (name, profile, from) = place
        val table = table(name)
        val db = active()
        val where = if (profile == null) "" else "WHERE ${table.columns[0]} = ?"
        val order = table.columns.take(table.keys).joinToString()
        val rows = JsonText.Rows()
        var size = 0
        db.rawQuery("SELECT ${table.columns.joinToString()} FROM $name $where ORDER BY $order LIMIT $PAGE_ROWS OFFSET $from",
            profile?.let { arrayOf(it) }).use {
            while (size < PAGE_SIZE && it.moveToNext()) {
                for (at in 0 until it.columnCount) size += rows.put(value(it, at))
                rows.endRow()
            }
        }
        val more = rows.count == PAGE_ROWS || size >= PAGE_SIZE
        val revision = revision(db)
        return Part(place, revision, JSONObject().put("revision", revision).put("rows", rows.json()).put("more", more),
            if (more) Place(name, profile, from + rows.count) else null)
    }

    /** Saves all of the changes, or none if another window has changed something since `base`. */
    @Synchronized fun apply(base: Long, changes: JSONArray?, token: String?): JSONObject {
        active()
        if (token != null) live(token)
        var revision = 0L
        val saved = write { db ->
            revision = revision(db)
            if (revision != base) return@write false
            revision++
            if (token != null) {
                putStaged(db, token, revision)
                db.execSQL("DELETE FROM staged WHERE token = ?", arrayOf(token))
            }
            if (changes != null) Writer(db, revision).use { writer ->
                for (at in 0 until changes.length()) {
                    val change = changes.getJSONArray(at)
                    writer.put(change.getString(0), change.getJSONArray(1), rowOf(change))
                }
            }
            db.execSQL("UPDATE meta SET revision = ?", arrayOf<Any>(revision))
            true
        }
        if (token != null) cancel(token)
        return JSONObject().put("saved", saved).put("revision", revision)
    }

    /** [save] for a record that does not exist yet. */
    fun add(profile: String, id: String, envelope: String, unchanged: (JSONArray) -> Boolean, verify: (String) -> Unit) =
        save(profile, id, null, envelope, unchanged, verify)

    /**
     * Saves a record and its change for the server in one step, by the rules of `commit` in vault-store.js. [parent] is the
     * envelope that the new one follows, or null for a new record. [unchanged] looks at the vault as it is now, and [verify]
     * at the envelope as the database gives it back: once before the rows are saved for good, and once from the file after
     * that. When one of them refuses, everything stays as it was. A page that is open sees the new revision and loads its
     * rows again.
     */
    @Synchronized fun save(profile: String, id: String, parent: String?, envelope: String, unchanged: (JSONArray) -> Boolean,
        verify: (String) -> Unit) {
        if (!holdsVaults()) throw VaultDatabaseException("not in use")
        active()
        val key = JSONArray().put(profile).put(id)
        val number = if (parent == null) 1L else JSONObject(parent).getLong("revision") + 1
        val changeKey = JSONArray(listOf(profile, id, number))
        var before: JSONArray? = null
        write { db ->
            val vault = find(db, "vaults", JSONArray().put(profile))
            if (vault == null || !unchanged(vault)) throw VaultDatabaseException("the vault changed")
            before = find(db, "records", key)
            val record = if (parent == null) {
                val waiting = DatabaseUtils.longForQuery(db, "SELECT EXISTS (SELECT 1 FROM outbox WHERE profile = ? AND id = ?)", arrayOf(profile, id))
                if (before != null || waiting != 0L) throw VaultDatabaseException("the record exists")
                JSONArray(listOf(profile, id, number, envelope, JSONObject.NULL, JSONObject.NULL, JSONObject.NULL))
            } else {
                val row = before
                if (row == null || row.isNull(3) || row.getString(3) != parent || objectOf(row, 5) != null) throw VaultDatabaseException("the record changed")
                // `true` stands for the envelope of the record, which is another one from now on.
                val synced = objectOf(row, 4)?.apply { if (opt("envelope") == true) put("envelope", JSONObject(parent)) }?.toString()
                JSONArray(listOf(profile, id, number, envelope, synced ?: JSONObject.NULL, JSONObject.NULL, row.get(6)))
            }
            val change = JSONArray(listOf(profile, id, number, envelope, parent ?: JSONObject.NULL, JSONObject.NULL))
            if (find(db, "outbox", changeKey) != null) throw VaultDatabaseException("the change exists")
            val revision = revision(db) + 1
            Writer(db, revision).use {
                it.put("records", key, record)
                it.put("outbox", changeKey, change)
            }
            db.execSQL("UPDATE meta SET revision = ?", arrayOf<Any>(revision))
            if (!same(change, find(db, "outbox", changeKey))) throw VaultDatabaseException("a row differs")
            verify(find(db, "records", key)!!.getString(3))
        }
        try {
            verify(saved("records", profile, id)!!.getString(3))
        } catch (error: Exception) {
            // Nobody else could read the rows yet, so they can still go. Otherwise a cancelled passkey would stay in the vault.
            write { db ->
                val revision = revision(db) + 1
                Writer(db, revision).use {
                    it.put("records", key, before)
                    it.put("outbox", changeKey, null)
                }
                db.execSQL("UPDATE meta SET revision = ?", arrayOf<Any>(revision))
            }
            throw error
        }
    }

    /** The keys of the changes that wait for the server, for the vaults of this account. */
    internal fun waiting(cloud: String): List<Triple<String, String, Long>> = read { db ->
        db.rawQuery("SELECT outbox.profile, outbox.id, outbox.revision FROM outbox JOIN vaults ON vaults.id = outbox.profile " +
            "WHERE vaults.cloud = ? ORDER BY 1, 2, 3", arrayOf(cloud)).use {
            buildList { while (it.moveToNext()) add(Triple(it.getString(0), it.getString(1), it.getLong(2))) }
        }
    }.orEmpty()

    /** Null when it does not wait any more, or while its vault gets a new password, which only the app can finish. */
    internal fun waitingChange(cloud: String, profile: String, id: String, revision: Long): WaitingChange? = read { db ->
        val vault = syncedVault(db, cloud, profile) ?: return@read null
        val change = find(db, "outbox", JSONArray(listOf(profile, id, revision))) ?: return@read null
        if (vault.has("rotation")) return@read null
        WaitingChange(profile, id, vault.getJSONObject("header"), JSONObject(change.getString(3)), objectOf(change, 4),
            vault.optBoolean("further"))
    }

    /**
     * The server has these changes now. The same as `receive` in vault-store.js does for answers that fit the outbox. An
     * open page reads its rows again after this, so give it many changes at once.
     */
    @Synchronized internal fun uploaded(cloud: String, changes: List<WaitingChange>) {
        if (!holdsVaults()) throw VaultDatabaseException("not in use")
        active()
        write { db ->
            val revision = revision(db) + 1
            if (Writer(db, revision).use { writer -> changes.count { uploaded(db, writer, cloud, it) } } > 0) {
                db.execSQL("UPDATE meta SET revision = ?", arrayOf<Any>(revision))
            }
        }
    }

    /** False when there is nothing to do: the page may have been faster, or the vault is gone. */
    private fun uploaded(db: SQLiteDatabase, writer: Writer, cloud: String, change: WaitingChange): Boolean {
        if (syncedVault(db, cloud, change.profile) == null) return false
        val waiting = find(db, "outbox", JSONArray(listOf(change.profile, change.id, change.revision))) ?: return false
        val key = JSONArray(listOf(change.profile, change.id))
        val record = find(db, "records", key) ?: return false
        if (JSONObject(waiting.getString(3)).toString() != change.envelope.toString()) return false
        val newest = listOf(4, 5).maxOf { at ->
            val frame = objectOf(record, at) ?: return@maxOf 0L
            frame.optJSONObject("envelope")?.getLong("revision") ?: record.getLong(2) // `true` stands for the envelope of the record.
        }
        if (change.revision < newest) return false
        val isLatest = JSONObject(record.getString(3)).toString() == change.envelope.toString()
        record.put(4, JSONObject().put("id", change.id).put("envelope", if (isLatest) true else change.envelope)
            .put("updatedAt", JSONObject.NULL).toString()).put(5, JSONObject.NULL)
        writer.put("records", key, record)
        val sent = db.rawQuery("SELECT revision FROM outbox WHERE profile = ? AND id = ? AND revision <= ${change.revision}",
            arrayOf(change.profile, change.id)).use { buildList { while (it.moveToNext()) add(it.getLong(0)) } }
        for (revision in sent) writer.put("outbox", JSONArray(listOf(change.profile, change.id, revision)), null)
        return true
    }

    /** The saved vault while it belongs to this account on the server. */
    private fun syncedVault(db: SQLiteDatabase, cloud: String, profile: String): JSONObject? =
        find(db, "vaults", JSONArray(listOf(profile)))?.takeIf { it.opt(3) == cloud }?.let { JSONObject(it.getString(4)) }

    /** The page writes a missing part as null or as the word. */
    private fun objectOf(row: JSONArray, at: Int): JSONObject? =
        if (row.isNull(at) || row.getString(at) == "null") null else JSONObject(row.getString(at))

    /** One row for autofill, or null when it does not exist or the vaults are not here. */
    fun saved(name: String, vararg key: String): JSONArray? = read { find(it, name, JSONArray(key)) }

    /** The same answer as [isNative], for autofill. */
    fun holdsVaults(): Boolean = read { true } == true

    /**
     * For autofill, which changes nothing at all: no file, no note, no sign. What needs a repair waits for the app. Null means
     * that the vaults are not here, and it throws when they should be but cannot be read.
     *
     * One thing cannot wait, because the app may stay closed for long: a change that ended in the middle, for example when
     * Android stopped the app. SQLite takes it back by itself, but only for a connection that may write.
     */
    @Synchronized private fun <T> read(work: (SQLiteDatabase) -> T): T? {
        val note = notes.getString("state", null)
        val sign = readSign()
        val here = note == ACTIVE || note == RETURNING || (sign != null && sign != RETURNED_HERE)
        val problem = try {
            if (file.exists()) {
                if (here && file.length() > 0 && File("${file.path}-journal").length() > 0) state(db())
                val flags = SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS
                SQLiteDatabase.openDatabase(file.path, null, flags, KeepDamagedFile).use { db ->
                    val state = state(db)
                    if (state == ACTIVE) return work(db)
                    if (state == RETURNED_HERE && note != ACTIVE) return null
                }
            }
            VaultDatabaseException("lost")
        } catch (error: Exception) {
            error
        }
        if (here) throw problem
        return null
    }

    fun close() = helper.close()

    /**
     * Whether the vaults are here. The notes and the sign outside the database say so too: if the database was lost or
     * replaced, the old copy in IndexedDB must not quietly take its place. No file is ever deleted here.
     */
    private fun isNative(): Boolean {
        val note = notes.getString("state", null)
        val sign = readSign()
        // The vaults are here, or were until a way back that may not have finished. Then a problem never leads to a copy.
        val here = note == ACTIVE || note == RETURNING || (sign != null && sign != RETURNED_HERE)
        if (!file.exists()) {
            if (here) throw VaultDatabaseException("lost") // Opening it would leave an empty file in its place.
            return false
        }
        val state = try {
            state(db())
        } catch (error: Exception) {
            if (here) throw error
            // Nothing is only here yet, or everything was copied back. A passing problem, such as a full phone, ends by itself.
            helper.close()
            if (error is SQLiteDatabaseCorruptException) setAside()
            return false
        }
        if (state == ACTIVE) {
            if (note != ACTIVE) note("state" to ACTIVE)
            writeSign(ACTIVE)
        } else if (note == ACTIVE || here && state != RETURNED_HERE) {
            throw VaultDatabaseException("lost")
        } else if (state == RETURNED_HERE) {
            if (note == RETURNING || notes.getString("database", null) != RETURNED) note("state" to null, "database" to RETURNED)
            writeSign(RETURNED_HERE)
        }
        return state == ACTIVE
    }

    /** Makes room for a new database. An earlier damaged file stays, and then nothing moves. */
    private fun setAside() {
        val aside = File("${file.path}.damaged")
        if (aside.exists()) return
        File("${file.path}-journal").renameTo(File("${aside.path}-journal"))
        file.renameTo(aside)
    }

    /** What the sign says. One that cannot be read still tells that the vaults were moved once. */
    private fun readSign(): String? = try {
        signFile.readFully().toString(Charsets.UTF_8)
    } catch (_: FileNotFoundException) {
        null
    } catch (_: IOException) {
        ""
    }

    /** The notes are saved already. If this fails, for example on a full phone, the next start tries again. */
    private fun writeSign(state: String) {
        if (readSign() == state) return
        try {
            val out = signFile.startWrite()
            try {
                out.write(state.toByteArray())
                signFile.finishWrite(out)
            } catch (_: IOException) {
                signFile.failWrite(out)
            }
        } catch (_: IOException) { /* See above. */ }
    }

    private fun note(vararg changes: Pair<String, String?>) {
        val edit = notes.edit()
        for ((name, value) in changes) edit.putString(name, value)
        if (!edit.commit()) throw VaultDatabaseException("could not be saved")
    }

    /** Counted before the move starts, so a move that ends the app cannot do so at every start. */
    private fun mayTry(): Boolean {
        val saved = notes.getString("attempts", null)?.split(':').orEmpty()
        val before = if (saved.firstOrNull() == version.toString()) saved.getOrNull(1)?.toIntOrNull() ?: 0 else 0
        if (before >= ATTEMPTS) return false
        return try { note("attempts" to "$version:${before + 1}"); true } catch (_: VaultDatabaseException) { false }
    }

    /** Another window ended the move, which says nothing about whether it works. */
    private fun forgetTry() {
        val (tried, count) = notes.getString("attempts", null)?.split(':')?.takeIf { it.size == 2 } ?: return
        try { note("attempts" to "$tried:${((count.toIntOrNull() ?: return) - 1).coerceAtLeast(0)}") } catch (_: VaultDatabaseException) { /* It counts then. */ }
    }

    private fun live(token: String, role: String? = null) {
        val found = tokens[token] ?: throw VaultDatabaseException("ended")
        if (role != null && (!found.moves || pages[found.page] != role)) throw VaultDatabaseException("ended")
    }

    /** Deletes what a page left behind that is gone or gave up. */
    private fun clearStaged() {
        if (!file.exists()) return
        val names = tokens.keys.joinToString { "'$it'" }
        if (DatabaseUtils.longForQuery(db(), "SELECT EXISTS (SELECT 1 FROM staged WHERE token NOT IN ($names))", null) == 0L) return
        write { it.execSQL("DELETE FROM staged WHERE token NOT IN ($names)") }
    }

    internal fun db(): SQLiteDatabase = helper.writableDatabase
    private fun active() = db().also { if (state(it) != ACTIVE) throw VaultDatabaseException("not in use") }
    private fun state(db: SQLiteDatabase) = DatabaseUtils.stringForQuery(db, "SELECT state FROM meta", null)
    private fun revision(db: SQLiteDatabase) = DatabaseUtils.longForQuery(db, "SELECT revision FROM meta", null)
    private fun table(name: String) = TABLES[name] ?: throw VaultDatabaseException("unknown table")

    private inline fun <T> write(work: (SQLiteDatabase) -> T): T {
        val db = db()
        prepared = null
        following = null
        settings(db)
        db.beginTransaction()
        try {
            return work(db).also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
    }

    private inner class Writer(private val db: SQLiteDatabase, private val revision: Long) : AutoCloseable {
        private val statements = HashMap<String, SQLiteStatement>()

        fun put(name: String, key: JSONArray, row: JSONArray?) {
            val table = table(name)
            val values = row ?: key
            if (key.length() != table.keys || values.length() != (if (row == null) table.keys else table.columns.size) ||
                (0 until table.keys).any { key.get(it).toString() != values.get(it).toString() }) throw VaultDatabaseException("not a row")
            checkSize(List(values.length(), values::get))
            val statement = statements.getOrPut("$name ${row == null}") {
                db.compileStatement(if (row == null) "DELETE FROM $name WHERE ${table.columns.take(table.keys).joinToString(" AND ") { "$it = ?" }}"
                else "INSERT OR REPLACE INTO $name (${table.columns.joinToString()}, changed) " +
                    "VALUES (${table.columns.joinToString { "?" }}, $revision)")
            }
            for (at in 0 until values.length()) bind(statement, at + 1, values.get(at))
            statement.executeUpdateDelete()
        }

        override fun close() = statements.values.forEach { it.close() }
    }

    private fun putStaged(db: SQLiteDatabase, token: String, revision: Long) = Writer(db, revision).use { writer ->
        eachStaged(db, token, writer::put)
    }

    private fun eachStaged(db: SQLiteDatabase, token: String, work: (String, JSONArray, JSONArray?) -> Unit) {
        db.rawQuery("SELECT store, key, row FROM staged WHERE token = ? ORDER BY n", arrayOf(token)).use {
            while (it.moveToNext()) work(it.getString(0), JSONArray(it.getString(1)), it.getString(2)?.let(::JSONArray))
        }
    }

    private fun find(db: SQLiteDatabase, name: String, key: JSONArray): JSONArray? {
        val table = table(name)
        // A revision is a number, and rawQuery would compare it as text.
        val where = table.columns.take(table.keys).withIndex().joinToString(" AND ") { (at, column) ->
            if (key.get(at) is Number) "$column = ${key.getLong(at)}" else "$column = ?"
        }
        val texts = (0 until table.keys).map(key::get).filterIsInstance<String>().toTypedArray()
        return db.rawQuery("SELECT ${table.columns.joinToString()} FROM $name WHERE $where", texts).use { if (it.moveToFirst()) row(it) else null }
    }

    companion object {
        const val NOTES = "vault-store"
        const val FIRST = "password-vault"
        const val RETURNED = "password-vault-returned"
        const val MOVE = "move"
        const val BACK = "back"
        const val NATIVE = "native"
        const val INDEXED_DB = "indexeddb"
        private const val WAITING = "waiting"
        private const val ACTIVE = "active"
        private const val SWITCHING = "switching"
        private const val RETURNING = "returning"
        /** In the database after a finished way back, so an empty file in its place is not taken for one. */
        private const val RETURNED_HERE = "returned"
        private const val ATTEMPTS = 5
        private const val PAGE_ROWS = 500
        private const val PAGE_SIZE = 1 shl 20
        /** Android reads no row above about 2 MB, so a larger one could be saved but never opened again. */
        private const val ROW_SIZE = 3 shl 19

        private val TABLES = linkedMapOf(
            "vaults" to Table(1, "id", "vault_id", "owner", "cloud", "data"),
            "records" to Table(2, "profile", "id", "revision", "envelope", "synced", "conflict", "rest"),
            "outbox" to Table(3, "profile", "id", "revision", "envelope", "parent", "rest"),
        )

        @Volatile private var shared: VaultDatabase? = null

        fun of(context: Context): VaultDatabase = shared ?: synchronized(this) {
            shared ?: VaultDatabase(context.applicationContext, BuildConfig.VAULT_STORE, BuildConfig.VERSION_CODE).also { shared = it }
        }

        /** Android would delete a damaged database. This keeps the file. */
        private val KeepDamagedFile = DatabaseErrorHandler { it.close() }

        /**
         * A change that was reported as saved must survive an empty battery, because the only other copy of a waiting
         * passkey is deleted then. And a deleted row must not stay readable in the file.
         */
        private fun settings(db: SQLiteDatabase) {
            for ((name, value, result) in listOf(Triple("journal_mode", "TRUNCATE", "truncate"), Triple("synchronous", "FULL", "2"),
                Triple("secure_delete", "ON", "1"))) {
                if (DatabaseUtils.stringForQuery(db, "PRAGMA $name", null) == result) continue
                db.rawQuery("PRAGMA $name = $value", null).use { it.moveToFirst() }
                if (DatabaseUtils.stringForQuery(db, "PRAGMA $name", null) != result) throw VaultDatabaseException("$name is not $value")
            }
        }

        private fun bind(statement: SQLiteStatement, at: Int, value: Any?) = when (value) {
            null, JSONObject.NULL -> statement.bindNull(at)
            is String -> statement.bindString(at, value)
            is Int, is Long -> statement.bindLong(at, (value as Number).toLong())
            else -> throw VaultDatabaseException("not a row")
        }

        /** The row of a change, or null to delete it. Anything else must not pass for a deletion. */
        private fun rowOf(change: JSONArray): JSONArray? {
            if (change.length() != 3) throw VaultDatabaseException("not a row")
            return if (change.isNull(2)) null else change.optJSONArray(2) ?: throw VaultDatabaseException("not a row")
        }

        private fun checkSize(values: List<Any?>) {
            val texts = values.filterIsInstance<String>()
            // No character takes more than three bytes, so most rows need no exact count.
            if (texts.sumOf { it.length * 3L } > ROW_SIZE && texts.sumOf { it.toByteArray().size.toLong() } > ROW_SIZE) {
                throw VaultDatabaseException("a row is too large")
            }
        }

        private fun row(cursor: Cursor) = JSONArray().apply {
            for (at in 0 until cursor.columnCount) put(value(cursor, at) ?: JSONObject.NULL)
        }

        private fun value(cursor: Cursor, at: Int): Any? = when (cursor.getType(at)) {
            Cursor.FIELD_TYPE_NULL -> null
            Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(at)
            else -> cursor.getString(at)
        }

        private fun same(a: JSONArray, b: JSONArray?) = b != null && a.length() == b.length() && (0 until a.length()).all {
            (a.get(it) is String) == (b.get(it) is String) && a.get(it).toString() == b.get(it).toString()
        }
    }
}
