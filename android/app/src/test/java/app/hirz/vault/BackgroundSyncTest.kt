package app.hirz.vault

import android.content.Context
import androidx.work.Configuration
import androidx.work.Data
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import java.io.File
import java.io.IOException
import java.security.Security
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Uploads while the app is closed: the real database and work of Android, and a server in memory. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [27, 35])
class BackgroundSyncTest {
    private val context: Context = RuntimeEnvironment.getApplication()
    private val cloud = FakeCloud()
    private val page = Any()
    private val database get() = VaultDatabase.of(context)
    private val header = JSONObject().put("version", 1).put("vaultId", "a".repeat(32))
        .put("salt", "s-_".repeat(7) + "w").put("nonce", "n".repeat(32)).put("ciphertext", "c_-c".repeat(16))
    private val id = "b".repeat(32)
    private val other = "c".repeat(32)

    @Before fun aSyncedVault() {
        newPhone()
        FakeKeys.entries.clear()
        FakeKeys.locked = false
        Security.addProvider(FakeKeys())
        WorkManagerTestInitHelper.initializeTestWorkManager(context, Configuration.Builder().setExecutor(Executors.newCachedThreadPool())
            .setTaskExecutor(SynchronousExecutor()).setWorkerFactory(object : WorkerFactory() {
                // The worker of the app, with the server in memory.
                override fun createWorker(appContext: Context, workerClassName: String, workerParameters: WorkerParameters): ListenableWorker {
                    assertEquals(SyncWorker::class.java.name, workerClassName)
                    return object : Worker(appContext, workerParameters) {
                        override fun doWork() = SyncWorker.answer(runAttemptCount) { push { isStopped } }
                    }
                }
            }).build())
        val token = database.open(page, true).getString("token")
        database.stage(token, JSONArray().put(vault()))
        database.finishMove(token, JSONObject().put("vaults", 1).put("records", 0).put("outbox", 0))
        SyncSession.save(context, SyncAccount("alice", "refresh"))
        cloud.header(header)
    }

    @After fun clean() {
        database.forget(context)
        SyncSession.file(context).delete()
        Security.removeProvider("AndroidKeyStore")
    }

    private fun row(vararg columns: Any?) = JSONArray(columns.map { it ?: JSONObject.NULL })
    private fun vault(id: String = "one", cloud: String? = "hirz-bd58e:alice", header: JSONObject = this.header, more: (JSONObject) -> Unit = {}): JSONArray {
        val saved = JSONObject().put("id", id).put("header", header).put("cloud", cloud).also(more)
        return row("vaults", row(id), row(id, header.getString("vaultId"), cloud, cloud, saved.toString()))
    }
    private fun envelope(revision: Int, mark: Char = 'x') = JSONObject().put("version", 1).put("revision", revision)
        .put("nonce", "${('a' + revision)}".repeat(32)).put("ciphertext", "$mark-_$mark".repeat(9))
    private fun change(vararg all: JSONArray) = assertTrue(database.apply(database.revision(), JSONArray(all.toList()), null).getBoolean("saved"))
    /** As the page saves a change of a record, which was on the server with [synced] before. */
    private fun edit(id: String, envelope: JSONObject, parent: JSONObject?, synced: JSONObject? = parent, profile: String = "one") = change(
        row("records", row(profile, id), row(profile, id, envelope.getInt("revision"), envelope.toString(),
            synced?.let { JSONObject().put("id", id).put("envelope", it).put("updatedAt", JSONObject.NULL).toString() }, null, null)),
        row("outbox", row(profile, id, envelope.getInt("revision")), row(profile, id, envelope.getInt("revision"), envelope.toString(), parent?.toString() ?: "null", null)))
    private fun addPasskey(id: String = this.id) = database.add("one", id, envelope(1).toString(), { true }) {}
    private fun waiting() = database.waiting("hirz-bd58e:alice").map { it.second to it.third }
    private fun saved(id: String = this.id, profile: String = "one") = database.saved("records", profile, id)!!
    private fun synced(id: String = this.id) = saved(id).takeUnless { it.isNull(4) }?.getString(4)
    private fun push(stopped: () -> Boolean = { false }) = CloudPush(context, cloud.client).run(stopped)

    @Test fun aNewPasskeyReachesTheServerWithoutTheApp() {
        addPasskey()
        val revision = database.revision()
        assertEquals(PushResult.DONE, push())
        assertEquals(1L, cloud.revision(id))
        assertEquals("x+/x".repeat(9), cloud.ciphertext(id))
        assertEquals(emptyList<Any>(), waiting())
        // The same text that the page writes when it uploads the record itself.
        assertEquals("""{"id":"$id","envelope":true,"updatedAt":null}""", synced())
        assertEquals(envelope(1).toString(), saved().getString(3))
        assertEquals("an open page loads its rows again", revision + 1, database.revision())
        assertEquals(listOf("token", "batchGet", "commit"), cloud.asked)
        assertEquals(PushResult.DONE, push())
        assertEquals("nothing waits, so nobody is asked", 3, cloud.asked.size)
    }

    /** What leaves the phone, and what stays on it, never holds more than the sealed record and the sign-in. */
    @Test fun onlySealedPartsAreSent() {
        edit(id, envelope(1), null)
        push()
        val (token, read, commit) = cloud.bodies
        assertEquals("grant_type=refresh_token&refresh_token=refresh", token)
        val name = "projects/hirz-bd58e/databases/(default)/documents/users/alice/vault/header"
        assertEquals(JSONObject("""{"documents":["$name","$name/records/$id"]}""").toString(), JSONObject(read).toString())
        val write = JSONObject(commit).getJSONArray("writes").getJSONObject(0)
        assertEquals(setOf("version", "revision", "nonce", "ciphertext"), write.getJSONObject("update").getJSONObject("fields").keys().asSequence().toSet())
        assertEquals(listOf("https://securetoken.googleapis.com/v1/token", "https://firestore.googleapis.com/v1/$name".substringBefore("/users") + ":batchGet",
            "https://firestore.googleapis.com/v1/$name".substringBefore("/users") + ":commit"), cloud.requests.map { it.url.toString() })
        val file = SyncSession.file(context).readBytes().toString(Charsets.ISO_8859_1)
        assertFalse("alice" in file || "refresh" in file)
        assertTrue(SyncSession.file(context).startsWith(context.noBackupFilesDir))
    }

    /** tests/firestore.rules.test.mjs sends these requests to the emulator, where the real rules must accept them. */
    @Test fun theRulesAreTestedWithTheseRequests() {
        addPasskey()
        push()
        edit(id, envelope(2), envelope(1))
        push()
        cloud.record(id, envelope(3, 'z'))
        edit(id, envelope(3), envelope(2))
        push()
        val names = listOf("create", "update").flatMap { listOf("$it token", "$it read", "$it end") }
        assertEquals("nothing is written over a conflict", listOf("token", "batchGet"), cloud.asked.drop(names.size))
        val seen = JSONObject().put("header", header)
        for ((at, name) in names.withIndex()) if (!name.endsWith("token")) seen.put(name, JSONObject()
            .put("method", cloud.asked[at]).put("body", JSONObject(cloud.bodies[at]
                .replace("2026-12-31T00:00:00.000001Z", "HEADER_TIME").replace(Regex("2026-12-31T[^\"]+Z"), "RECORD_TIME"))))
        assertEquals(File(System.getProperty("hirz.repo"), "tests/fixtures/background-sync.json").readText().trim(), seen.toString(2).replace("\\/", "/"))
    }

    @Test fun severalEditsGoUpInTheirOrder() {
        cloud.record(id, envelope(1))
        edit(id, envelope(2), envelope(1))
        edit(id, envelope(3), envelope(2), envelope(1))
        edit(other, envelope(1), null)
        assertEquals(PushResult.DONE, push())
        assertEquals(3L to 1L, cloud.revision(id) to cloud.revision(other))
        assertEquals(emptyList<Any>(), waiting())
        assertEquals("""{"id":"$id","envelope":true,"updatedAt":null}""", synced())
    }

    /** The first answer is on its way while the owner saves once more: the newer change must stay in the outbox. */
    @Test fun aChangeDuringTheUploadIsNotLost() {
        addPasskey()
        cloud.after = { if (it == "commit") { cloud.after = {}; edit(id, envelope(2), envelope(1), null) } }
        assertEquals(PushResult.DONE, push())
        assertEquals(listOf(id to 2L), waiting())
        assertEquals("the older version is marked as synced", envelope(1).toString(), JSONObject(synced()!!).getJSONObject("envelope").toString())
        assertEquals(envelope(2).toString(), saved().getString(3))
        push()
        assertEquals(2L, cloud.revision(id))
        assertEquals(emptyList<Any>(), waiting())
    }

    @Test fun aNewerVersionFromAnotherDeviceIsNeverOverwritten() {
        val theirs = envelope(2, 'z')
        cloud.record(id, theirs)
        edit(id, envelope(2), envelope(1))
        edit(id, envelope(3), envelope(2), envelope(1))
        edit(other, envelope(1), null)
        val before = saved().toString()
        assertEquals(PushResult.DONE, push())
        assertEquals("z+/z".repeat(9), cloud.ciphertext(id))
        assertEquals("the app shows the conflict and asks the owner", listOf(id to 2L, id to 3L), waiting())
        assertEquals(before, saved().toString())
        assertEquals("everything else still goes up", 1L, cloud.revision(other))
    }

    /** Something changes on the server between the check and the write. The server refuses the write, and the next look finds it. */
    private fun race(change: () -> Unit) {
        cloud.asked.clear()
        cloud.before = { if (it == "commit") { cloud.before = { null }; change() }; null }
        assertEquals(PushResult.DONE, push())
        assertEquals(listOf("token", "batchGet", "commit", "batchGet"), cloud.asked)
    }

    @Test fun aRaceWithAnotherDeviceEndsAsAConflict() {
        cloud.record(id, envelope(1))
        edit(id, envelope(2), envelope(1))
        race { cloud.record(id, envelope(2, 'z')) }
        assertEquals("z+/z".repeat(9), cloud.ciphertext(id))
        assertEquals(listOf(id to 2L), waiting())
    }

    @Test fun aRaceForANewRecordEndsAsAConflict() {
        addPasskey()
        race { cloud.record(id, envelope(1, 'z')) }
        assertEquals("z+/z".repeat(9), cloud.ciphertext(id))
        assertEquals(listOf(id to 1L), waiting())
    }

    @Test fun aNewPasswordDuringTheUploadStopsIt() {
        addPasskey()
        race { cloud.header(JSONObject(header.toString()).put("salt", "t".repeat(22))) }
        assertNull(cloud.revision(id))
        assertEquals(listOf(id to 1L), waiting())
    }

    @Test fun documentsThatChangeAllTheTimeAreTriedLater() {
        addPasskey()
        cloud.before = { if (it == "commit") cloud.header(header); null }
        assertEquals(PushResult.RETRY, push())
        assertEquals(3, cloud.count("commit"))
        assertEquals(listOf(id to 1L), waiting())
    }

    @Test fun aDamagedRecordOnTheServerStays() {
        addPasskey()
        cloud.record(id, envelope(1, 'z'))
        val saved = cloud.documents.values.last()
        saved.getJSONObject("fields").remove("nonce")
        assertEquals(PushResult.DONE, push())
        assertEquals(0, cloud.count("commit"))
        assertEquals(listOf(id to 1L), waiting())
    }

    @Test fun anOldVaultWithTextInItsHeaderIsTheSame() {
        cloud.header(header, text = true)
        addPasskey()
        push()
        assertEquals(1L, cloud.revision(id))
    }

    /** An open page reads all its rows again after a change from here, so a long upload must not change them all the time. */
    @Test fun aLongUploadChangesTheDatabaseOnlyAFewTimes() {
        repeat(45) { addPasskey("%032x".format(it)) }
        val before = database.revision()
        assertEquals(PushResult.DONE, push())
        assertEquals(before + 3, database.revision())
        assertEquals(emptyList<Any>(), waiting())
    }

    /** The app comes to the front, or Android ends the run. What the server has already is noted before. */
    @Test fun aRunThatHasToStopNotesWhatItDid() {
        repeat(5) { addPasskey("%032x".format(it)) }
        assertEquals(PushResult.RETRY, push { cloud.count("commit") == 2 })
        assertEquals(2, cloud.count("commit"))
        assertEquals(3, waiting().size)
        assertEquals(PushResult.DONE, push())
        assertEquals(5, cloud.count("commit"))
    }

    @Test fun theWorkOfTheAppStopsWhileTheAppIsOpen() {
        addPasskey()
        val plugin = HirzSyncPlugin()
        plugin.handleOnStart()
        try {
            assertTrue(BackgroundSync.appVisible)
            val worker = TestListenableWorkerBuilder.from(context, SyncWorker::class.java).build() as SyncWorker
            assertEquals("the page uploads", ListenableWorker.Result.retry(), worker.doWork())
        } finally {
            BackgroundSync.appVisible = false
        }
        SyncSession.forget(context, "alice")
        val worker = TestListenableWorkerBuilder.from(context, SyncWorker::class.java).build() as SyncWorker
        assertEquals("nobody is signed in", ListenableWorker.Result.success(), worker.doWork())
    }

    @Test fun aRecordThatTheServerLostIsLeftToTheApp() {
        edit(id, envelope(2), envelope(1))
        push()
        assertNull(cloud.revision(id))
        assertEquals(listOf(id to 2L), waiting())
    }

    @Test fun anAnswerThatGotLostUploadsNothingTwice() {
        addPasskey()
        cloud.after = { if (it == "commit") throw IOException("lost") }
        assertEquals(PushResult.RETRY, push())
        assertEquals(1L to listOf(id to 1L), cloud.revision(id) to waiting())
        cloud.after = {}
        assertEquals(PushResult.DONE, push())
        assertEquals(1, cloud.count("commit"))
        assertEquals(emptyList<Any>(), waiting())
    }

    @Test fun anotherPasswordOrVaultOnTheServerStopsEverything() {
        addPasskey()
        cloud.header(JSONObject(header.toString()).put("salt", "t".repeat(22)))
        assertEquals(PushResult.DONE, push())
        cloud.documents.clear()
        assertEquals(PushResult.DONE, push())
        assertEquals(0, cloud.count("commit"))
        assertEquals(listOf(id to 1L), waiting())
    }

    /** A vault that this phone keeps to itself, one of another account, and one that is just getting a new password. */
    @Test fun otherVaultsStayOnThePhone() {
        change(vault("local", null), vault("bob", "hirz-bd58e:bob"), vault { it.put("rotation", header) })
        for (profile in listOf("local", "bob", "one")) edit(id, envelope(1), null, profile = profile)
        assertEquals(PushResult.DONE, push())
        assertEquals(emptyList<String>(), cloud.asked)
        for (profile in listOf("local", "bob", "one")) assertTrue(saved(profile = profile).isNull(4))
    }

    private val furtherHeader = JSONObject(header.toString()).put("vaultId", "d".repeat(32)).put("salt", "u".repeat(22))
    private fun twoCloudVaults() {
        change(vault("a further", header = furtherHeader) { it.put("further", true) })
        cloud.header(furtherHeader, further = true)
    }
    private fun records(vaultId: String? = null) =
        cloud.documents.keys.filter { it.startsWith("${cloud.place(vaultId)}/records/") }.map { it.substringAfterLast('/') }

    /** Each change goes to the place of its own vault, also for the same record id in both. */
    @Test fun everyVaultUploadsToItsOwnPlace() {
        twoCloudVaults()
        edit(id, envelope(1, 'f'), null, profile = "a further")
        edit(other, envelope(1), null, profile = "a further")
        edit(id, envelope(1), null)
        assertEquals(PushResult.DONE, push())
        assertEquals(emptyList<Any>(), waiting())
        assertEquals(listOf(id), records())
        assertEquals(listOf(id, other), records(furtherHeader.getString("vaultId")))
        assertEquals("x+/x".repeat(9), cloud.ciphertext(id))
        edit(id, envelope(2, 'f'), envelope(1, 'f'), profile = "a further")
        assertEquals(PushResult.DONE, push())
        assertEquals("the other vault keeps its own", 1L, cloud.revision(id))
        assertEquals(emptyList<Any>(), waiting())
    }

    /** tests/firestore.rules.test.mjs sends the same requests with the place of a further vault to the real rules. */
    @Test fun aFurtherVaultDiffersOnlyInItsPlace() {
        addPasskey()
        push()
        val first = cloud.bodies.drop(1).toList()
        cloud.bodies.clear()
        cloud.documents.clear()
        change(vault { it.put("further", true) })
        cloud.header(header, further = true)
        // The same record as before, which the server does not have yet.
        edit(id, envelope(1), null)
        push()
        fun plain(body: String) = body.replace(Regex("2026-12-31T[^\"]+Z"), "TIME").replace("\\/", "/")
        assertEquals(2, first.size)
        assertEquals(first.map { plain(it).replace("/vault/header", "/vaults/${"a".repeat(32)}") }, cloud.bodies.drop(1).map(::plain))
    }

    /** A vault is never looked for in the place of the other, and what is there is not touched. */
    @Test fun aFurtherVaultThatIsGoneLeavesTheOthersAlone() {
        twoCloudVaults()
        cloud.documents.remove(cloud.place(furtherHeader.getString("vaultId")))
        edit(id, envelope(1), null, profile = "a further")
        edit(id, envelope(1, 'z'), null)
        assertEquals(PushResult.DONE, push())
        assertEquals("z+/z".repeat(9), cloud.ciphertext(id))
        assertEquals(listOf(id), records())
        assertEquals(emptyList<String>(), records(furtherHeader.getString("vaultId")))
        assertEquals(listOf("a further"), database.waiting("hirz-bd58e:alice").map { it.first })
    }

    /** The same for the first vault, which another device can delete while there are further ones. */
    @Test fun aFirstVaultThatIsGoneLeavesTheOthersAlone() {
        change(vault("z further", header = furtherHeader) { it.put("further", true) })
        cloud.header(furtherHeader, further = true)
        cloud.documents.remove(cloud.place())
        edit(id, envelope(1), null)
        edit(other, envelope(1), null)
        edit(id, envelope(1), null, profile = "z further")
        assertEquals(PushResult.DONE, push())
        assertEquals("a vault that is gone is asked about once", 2, cloud.count("batchGet"))
        assertEquals(listOf(id), records(furtherHeader.getString("vaultId")))
        assertEquals(listOf("one", "one"), database.waiting("hirz-bd58e:alice").map { it.first })
    }

    /** Rules that do not know further vaults must not hold back the first one. Without access at all, the run ends as before. */
    @Test fun rulesWithoutFurtherVaultsStopOnlyThese() {
        twoCloudVaults()
        edit(id, envelope(1), null, profile = "a further")
        edit(other, envelope(1), null, profile = "a further")
        edit(id, envelope(1), null)
        cloud.before = { name -> if (name == "batchGet" && "vaults" in cloud.bodies.last()) cloud.problem(403, "PERMISSION_DENIED") else null }
        assertEquals(PushResult.DONE, push())
        assertEquals(listOf(id), records())
        assertEquals("a refused vault is asked about once", 2, cloud.count("batchGet"))
        assertEquals(listOf("a further", "a further"), database.waiting("hirz-bd58e:alice").map { it.first })
        edit(id, envelope(2), envelope(1))
        cloud.before = { name -> if (name == "batchGet") cloud.problem(403, "PERMISSION_DENIED") else null }
        assertEquals(PushResult.DONE, push())
        assertEquals(3, waiting().size)
        cloud.before = { null }
        assertEquals(PushResult.DONE, push())
        assertEquals(emptyList<Any>(), waiting())
        assertEquals(listOf(id, other), records(furtherHeader.getString("vaultId")))
    }

    @Test fun anExpiredTokenIsReplacedOnce() {
        addPasskey()
        addPasskey(other)
        // The one of this run ends after the first record, as in a long upload.
        var expired = false
        cloud.before = { if (it == "batchGet" && cloud.count("commit") == 1 && !expired) { expired = true; cloud.problem(401, "UNAUTHENTICATED") } else null }
        assertEquals(PushResult.DONE, push())
        assertEquals(2, cloud.count("token"))
        assertEquals(emptyList<Any>(), waiting())

        addPasskey("d".repeat(32))
        cloud.asked.clear()
        cloud.before = { if (it == "batchGet") cloud.problem(401, "UNAUTHENTICATED") else null }
        assertEquals("no endless tries", PushResult.DONE, push())
        assertEquals(listOf("token", "batchGet"), cloud.asked)
        assertNotNull(SyncSession.read(context))
    }

    @Test fun aSignInThatTheServerEndedIsForgotten() {
        addPasskey()
        for (reason in listOf("TOKEN_EXPIRED", "USER_DISABLED", "USER_NOT_FOUND", "INVALID_REFRESH_TOKEN")) {
            SyncSession.save(context, SyncAccount("alice", "refresh"))
            cloud.asked.clear()
            cloud.before = { cloud.problem(400, reason) }
            assertEquals(PushResult.DONE, push())
            assertNull(reason, SyncSession.read(context))
            push()
            assertEquals("nobody asks again", listOf("token"), cloud.asked)
        }
        assertEquals("the change waits for the next sign-in", listOf(id to 1L), waiting())
        // A new sign-in that came meanwhile stays.
        SyncSession.save(context, SyncAccount("alice", "refresh"))
        cloud.before = { SyncSession.save(context, SyncAccount("alice", "newer")); cloud.problem(400, "TOKEN_EXPIRED") }
        push()
        assertEquals("newer", SyncSession.read(context)!!.refreshToken)
        cloud.before = { null }
        push()
        assertEquals(1L, cloud.revision(id))
    }

    /** The access of the owner ended on the server. */
    @Test fun aRefusalOfTheRulesIsNotTriedForever() {
        addPasskey()
        cloud.before = { if (it == "batchGet") cloud.problem(403, "PERMISSION_DENIED") else null }
        assertEquals(PushResult.DONE, push())
        assertEquals(listOf(id to 1L), waiting())
        // Only this one record is refused.
        addPasskey(other)
        cloud.before = { if (it == "commit" && cloud.count("commit") == 1) cloud.problem(403, "PERMISSION_DENIED") else null }
        assertEquals(PushResult.DONE, push())
        assertEquals(null to 1L, cloud.revision(id) to cloud.revision(other))
        assertEquals(listOf(id to 1L), waiting())
    }

    @Test fun aServerThatIsBusyOrFarAwayIsAskedLater() {
        addPasskey()
        for (step in listOf("token", "batchGet", "commit")) {
            for (status in listOf(429, 500, 503)) {
                cloud.before = { if (it == step) cloud.problem(status, "UNAVAILABLE") else null }
                assertEquals("$step $status", PushResult.RETRY, push())
            }
            cloud.before = { if (it == step) throw IOException("offline") else null }
            assertEquals(step, PushResult.RETRY, push())
            cloud.before = { if (it == step && step != "commit") 200 to "<html>" else null }
            if (step != "commit") assertEquals(step, PushResult.RETRY, push())
        }
        assertEquals(listOf(id to 1L), waiting())
        assertNotNull(SyncSession.read(context))
        cloud.before = { null }
        assertEquals(PushResult.DONE, push())
        assertEquals(1L, cloud.revision(id))
    }

    @Test fun loggingOutStopsAnUploadThatRuns() {
        addPasskey()
        addPasskey(other)
        cloud.after = { if (it == "commit") SyncSession.forget(context, "alice") }
        push()
        assertEquals(1, cloud.count("commit"))
        assertEquals(1, waiting().size)
        assertFalse(SyncSession.file(context).exists())
        push()
        assertEquals(1, cloud.count("commit"))

        // Between the check and the write.
        SyncSession.save(context, SyncAccount("alice", "refresh"))
        cloud.after = { if (it == "batchGet") SyncSession.forget(context, "alice") }
        push()
        assertEquals(1, cloud.count("commit"))
        assertEquals(1, waiting().size)
    }

    @Test fun aSignInThatCannotBeOpenedNowIsTriedAgain() {
        addPasskey()
        val keys = FakeKeys.entries.toMap()
        FakeKeys.entries.clear()
        BackgroundSync.schedule(context)
        assertEquals(1, works().size)
        assertThrows(IllegalStateException::class.java) { push() }
        FakeKeys.entries.putAll(keys)
        assertEquals(PushResult.DONE, push())
        assertEquals(1L, cloud.revision(id))
    }

    @Test fun theSignInBelongsToOneAccount() {
        SyncSession.forget(context, "bob")
        assertEquals("refresh", SyncSession.read(context)!!.refreshToken)
        SyncSession.save(context, SyncAccount("bob", "his"))
        assertEquals("bob", SyncSession.read(context)!!.uid)
        // One that cannot be opened any more counts as none, never stays behind, and makes room for the next one.
        FakeKeys.entries.clear()
        assertNull(SyncSession.read(context))
        SyncSession.save(context, SyncAccount("bob", "his"))
        assertEquals("his", SyncSession.read(context)!!.refreshToken)
        File(SyncSession.file(context).path).writeBytes(ByteArray(40))
        assertNull(SyncSession.read(context))
        SyncSession.forget(context, "alice")
        assertFalse(SyncSession.file(context).exists())
    }

    // --- The work of Android

    private val manager get() = WorkManager.getInstance(context)
    private fun works() = manager.getWorkInfosForUniqueWork(BackgroundSync.NAME).get().filterNot { it.state.isFinished }

    @Test fun workWaitsForANetworkAndSavesNothingAboutTheVault() {
        BackgroundSync.schedule(context)
        assertEquals("nothing waits", emptyList<WorkInfo>(), works())
        addPasskey()
        BackgroundSync.schedule(context)
        val work = works().single()
        assertEquals(WorkInfo.State.ENQUEUED, work.state)
        assertEquals(NetworkType.CONNECTED, work.constraints.requiredNetworkType)
        assertEquals(setOf(SyncWorker::class.java.name), work.tags)
        assertEquals(0, work.progress.keyValueMap.size + work.outputData.keyValueMap.size)
        assertEquals("no account, vault or record", Data.EMPTY, BackgroundSync.work().workSpec.input)
        SyncSession.forget(context, "alice")
        manager.cancelUniqueWork(BackgroundSync.NAME).result.get()
        BackgroundSync.schedule(context)
        assertEquals("nobody is signed in", emptyList<WorkInfo>(), works())
    }

    @Test fun manyChangesWaitAsOneWork() {
        val first = run { addPasskey(); BackgroundSync.schedule(context); works().single().id }
        repeat(20) { addPasskey("%032x".format(it)); BackgroundSync.schedule(context) }
        assertEquals(listOf(first), works().map { it.id })
        push()
        assertEquals(emptyList<Any>(), waiting())
        assertEquals("one sign-in for all of them", 1, cloud.count("token"))
        assertEquals(21, cloud.count("commit"))
    }

    private fun networkIsBack(work: WorkInfo = works().single { it.state == WorkInfo.State.ENQUEUED }) =
        WorkManagerTestInitHelper.getTestDriver(context)!!.run { setAllConstraintsMet(work.id); setInitialDelayMet(work.id) }

    private fun until(what: String, done: () -> Boolean) {
        val end = System.nanoTime() + 20_000_000_000
        while (!done()) { assertTrue(what, System.nanoTime() < end); Thread.sleep(10) }
    }

    @Test fun aPasskeyThatWasSavedOfflineGoesUpWhenTheNetworkIsBack() {
        addPasskey()
        BackgroundSync.schedule(context)
        assertEquals(emptyList<String>(), cloud.asked)
        networkIsBack()
        until("uploaded") { works().isEmpty() }
        assertEquals(1L, cloud.revision(id))
        assertEquals(emptyList<Any>(), waiting())
    }

    @Test fun aFailureIsTriedAgainAndANewChangeDoesNotWaitForThat() {
        cloud.before = { throw IOException("offline") }
        addPasskey()
        BackgroundSync.schedule(context)
        networkIsBack()
        until("the first try") { works().single().run { state == WorkInfo.State.ENQUEUED && runAttemptCount == 1 } }
        val failed = works().single()
        assertTrue("it tries again by itself", failed.nextScheduleTimeMillis > System.currentTimeMillis())
        addPasskey(other)
        BackgroundSync.schedule(context)
        val next = works().single()
        assertTrue(next.id != failed.id && next.runAttemptCount == 0)
        cloud.before = { null }
        networkIsBack()
        until("uploaded") { works().isEmpty() }
        assertEquals(1L to 1L, cloud.revision(id) to cloud.revision(other))
    }

    /** The run has read the outbox already. What is saved now must not be forgotten when that run ends. */
    @Test fun aChangeDuringARunGetsOneMoreRun() {
        val begun = CountDownLatch(1)
        val goOn = CountDownLatch(1)
        cloud.before = { if (it == "token" && begun.count == 1L) { begun.countDown(); goOn.await(20, TimeUnit.SECONDS) }; null }
        addPasskey()
        BackgroundSync.schedule(context)
        networkIsBack()
        assertTrue(begun.await(20, TimeUnit.SECONDS))
        repeat(5) { addPasskey("%032x".format(it)); BackgroundSync.schedule(context) }
        assertEquals(listOf(WorkInfo.State.BLOCKED, WorkInfo.State.RUNNING), works().map { it.state }.sortedBy { it.name })
        goOn.countDown()
        until("the first run") { works().size == 1 && works().single().state == WorkInfo.State.ENQUEUED }
        networkIsBack()
        until("the second run") { works().isEmpty() }
        assertEquals(emptyList<Any>(), waiting())
        assertEquals(6, cloud.count("commit"))
    }

    @Test fun theWorkerTriesAgainOnlyWhenThatCanHelp() {
        assertEquals(ListenableWorker.Result.success(), SyncWorker.answer(0) { PushResult.DONE })
        assertEquals(ListenableWorker.Result.retry(), SyncWorker.answer(50) { PushResult.RETRY })
        assertEquals(ListenableWorker.Result.retry(), SyncWorker.answer(1) { throw VaultDatabaseException("lost") })
        assertEquals(ListenableWorker.Result.success(), SyncWorker.answer(10) { throw VaultDatabaseException("lost") })
    }
}
