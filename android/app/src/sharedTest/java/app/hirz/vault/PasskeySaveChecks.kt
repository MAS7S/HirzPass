package app.hirz.vault

import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.WorkManagerTestInitHelper
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** A new passkey goes into the vault itself: the real library and the real database. */
abstract class PasskeySaveChecks : SealedVaultChecks() {
    /** The key of the waiting passkeys opens now, as after a fingerprint. */
    abstract fun checkOwner()

    private val gate = SaveGate()
    private var asked = 0
    /** As the page of the app gets them. */
    protected fun rows(name: String) = JSONObject(database.load(name, null, 0).toString()).getJSONArray("rows")
    private fun records() = rows("records").let { all -> List(all.length(), all::getJSONArray) }.filter { it.getString(1) != id }
    private fun waiting() = copy.all.keys.filter { it.startsWith("passkey.") }.map { it.removePrefix("passkey.") }

    protected fun passkey(user: String = "person") = JSONObject().put("type", "password").put("title", "A/B \u0645\u0641\u062a\u0627\u062d \uD83D\uDE00 \"\\/")
        .put("username", user).put("password", "").put("url", "https://example.test").put("modifiedAt", 1766900000000)
        .put("siteKey", NativePasskeys.create("example.test", JSONObject().put("id", "dXNlcg"), NativePasskeys.ES256).first.put("createdAt", 1766900000000))

    private fun opened() = OpenedVault(found(), byDevice())
    private fun save(account: JSONObject, opened: OpenedVault? = opened(), confirm: () -> PasskeyFailure? = { FillMemory.authorize(context); null }) =
        PasskeySave(context, NativeVault(context), gate) { asked++; confirm() }.save("one", account, opened).also { gate.reopen() }
    private fun fails(expected: PasskeyFailure, work: () -> Unit) =
        assertEquals(expected, assertThrows(CredentialFailure::class.java) { work() }.reason)
    private fun nothingIsSaved() {
        assertEquals(emptyList<JSONArray>(), records())
        assertEquals(0, rows("outbox").length())
        assertEquals(emptyList<String>(), waiting())
    }

    @Before fun use() {
        checkOwner()
        NativeVault(context).replace("one", JSONArray(), JSONArray())
    }

    @Test fun thePasskeyIsInTheVaultAndWorksAtOnce() {
        val account = passkey()
        val base = database.revision()
        val vault = opened()
        save(account, vault)
        assertEquals(0, asked)
        val record = records().single()
        val name = record.getString(1)
        assertTrue(name.matches(Regex("[0-9a-f]{32}")))
        assertEquals(row("one", name, 1, record.getString(3), null, null, null).toString(), record.toString())
        assertEquals(row("one", name, 1, record.getString(3), null, null).toString(), rows("outbox").getJSONArray(0).toString())
        assertEquals(1, rows("outbox").length())
        assertEquals(base + 1, database.revision())
        val content = VaultCore.unlockWithPassword(masterPassword.utf8(), found().header).use { it.openRecord(name, record.getString(3))!! }
        // JSON.stringify would write the same.
        assertEquals(account.toString().replace("\\/", "/"), String(content))
        assertEquals(account.toString(), JSONObject(String(content)).toString())

        // Signing in uses the copy, which has the same id. The app needs no fingerprint for it, and takes it away later.
        assertEquals(listOf(name), waiting())
        assertEquals(listOf(name), NativeVault(context).index().objects().map { it.getString("id") })
        FillMemory.clear()
        assertTrue(NativeVault.isWaiting(context, "one"))
        assertEquals(0, NativeVault(context).pending("one").length())
        FillMemory.authorize(context)
        assertEquals(account.getJSONObject("siteKey").toString(), NativeVault(context).passkey(name, "one").toString())
        val snapshot = JSONArray().put(JSONObject().put("id", name).put("title", "t").put("siteKey", account.getJSONObject("siteKey")))
        NativeVault(context).replace("one", snapshot, snapshot)
        assertEquals(emptyList<String>(), waiting())
        assertEquals(listOf(name), NativeVault(context).index().objects().map { it.getString("id") })
        assertFalse("autofill stays locked", FillVault.isOpen("one"))
    }

    /** The real keystore, database and library, with a server in memory. The app is closed. */
    @Test fun thePasskeyIsUploadedWithoutTheApp() {
        WorkManagerTestInitHelper.initializeTestWorkManager(context) // Here nothing runs by itself and asks the real server.
        val project = context.getString(R.string.project_id)
        val synced = JSONObject(database.saved("vaults", "one")!!.getString(4)).put("cloud", "$project:alice")
        write(change("vaults", listOf("one"), row("one", null, "$project:alice", "$project:alice", synced.toString())))
        val cloud = FakeCloud().apply { header(synced.getJSONObject("header")) }
        val works = { WorkManager.getInstance(context).getWorkInfosForUniqueWork(BackgroundSync.NAME).get() }
        try {
            save(passkey())
            BackgroundSync.schedule(context)
            assertEquals("nobody is signed in", 0, works().size)
            SyncSession.save(context, SyncAccount("alice", "refresh"))
            assertEquals("refresh", SyncSession.read(context)?.refreshToken)
            save(passkey("second"))
            repeat(200) { if (works().isEmpty()) Thread.sleep(50) } // It is asked for behind the answer to the website.
            assertEquals(WorkInfo.State.ENQUEUED, works().single().state)

            FillVault.lock()
            FillMemory.clear()
            assertEquals(PushResult.DONE, CloudPush(context, cloud.client).run())
            assertEquals(0, rows("outbox").length())
            assertEquals(2, records().size)
            VaultCore.unlockWithPassword(masterPassword.utf8(), found().header).use { vault ->
                for (record in records()) {
                    val name = record.getString(1)
                    val sent = JSONObject(record.getString(3)).put("ciphertext", cloud.ciphertext(name)!!.replace('+', '-').replace('/', '_').trimEnd('='))
                    assertTrue("another device can open it", "siteKey" in String(vault.openRecord(name, sent.toString())!!))
                }
            }
        } finally {
            SyncSession.forget(context, "alice")
            WorkManager.getInstance(context).cancelAllWork().result.get()
        }
        assertFalse(SyncSession.file(context).exists())
        assertNull(SyncSession.read(context))
    }

    @Test fun withoutItsCopyItIsStillSaved() {
        copy.edit().putString("profile", "one").commit()
        val other = object : android.content.ContextWrapper(context) {
            override fun getSharedPreferences(name: String, mode: Int) =
                super.getSharedPreferences(if (name == NativeVault.PREFS_NAME) "no-copy" else name, mode)
        }
        PasskeySave(context, NativeVault(other), gate) { throw AssertionError("asked") }.save("one", passkey(), opened())
        assertEquals(1, records().size)
        assertEquals(emptyList<String>(), waiting())
    }

    /** The app is open and writes its own rows, over and over. Nothing gets lost, on either side. */
    @Test fun anOpenAppThatWritesAtTheSameTimeLosesNothing() {
        val problem = AtomicReference<Throwable>()
        val app = thread {
            try {
                repeat(40) { at ->
                    do {
                        val base = database.revision()
                        val change = record("app$at", login.getString("envelope"))
                    } while (!database.apply(base, JSONArray().put(change), null).getBoolean("saved"))
                }
            } catch (error: Throwable) { problem.set(error) }
        }
        repeat(8) { save(passkey("person$it")) }
        app.join(60_000)
        problem.get()?.let { throw it }
        assertEquals(48, records().size)
        assertEquals(waiting().toSet(), records().map { it.getString(1) }.filter { !it.startsWith("app") }.toSet())
    }

    @Test fun anotherPasskeyOfTheSameAccountStaysAsItIs() {
        save(passkey())
        val first = records().single().toString()
        save(passkey())
        assertEquals(2, records().size)
        assertTrue(first in records().map { it.toString() })
        assertEquals(2, NativeVault(context).index().length())
    }

    /** For example a new snapshot of the open app, which closes every vault. The owner is still there. */
    @Test fun aVaultThatClosesMeanwhileLeavesThePasskeyWaiting() {
        val vault = opened()
        VaultCore.closeAll()
        save(passkey(), vault)
        assertEquals(1, asked)
        assertEquals(emptyList<JSONArray>(), records())
        assertEquals(waiting(), NativeVault(context).pending("one").objects().map { it.getString("recordId") })
        assertEquals(1, waiting().size)
    }

    /** The snapshot of the open app can end the check once more, right after the answer. */
    @Test fun aCheckThatEndsBeforeItIsUsedIsMadeAgain() {
        val vault = opened()
        VaultCore.closeAll()
        save(passkey(), vault) { FillMemory.authorize(context); if (asked == 1) FillMemory.clear(); null }
        assertEquals(2, asked)
        assertEquals(emptyList<JSONArray>(), records())
        assertEquals(1, waiting().size)
        val name = waiting().single()
        NativeVault(context).replace("one", JSONArray(), JSONArray().put(JSONObject().put("id", name).put("siteKey", JSONObject())))

        // It is still time to cancel.
        asked = 0
        val other = opened()
        VaultCore.closeAll()
        fails(PasskeyFailure.BIOMETRIC_CANCELLED) {
            save(passkey(), other) { if (asked == 1) { FillMemory.clear(); null } else { assertTrue(gate.leave()); PasskeyFailure.BIOMETRIC_CANCELLED } }
        }
        nothingIsSaved()
    }

    @Test fun aPhoneThatLocksMeanwhileSavesNothing() {
        val vault = opened()
        FillMemory.clear()
        fails(PasskeyFailure.UNLOCK_FAILED) { save(passkey(), vault) { PasskeyFailure.UNLOCK_FAILED } }
        nothingIsSaved()
        // Even when somebody was checked before: a locked phone gives no authorization.
        gate.reopen()
        fails(PasskeyFailure.SAVE_FAILED) { save(passkey(), vault) { null } }
        nothingIsSaved()
    }

    @Test fun whoCancelsSavesNothing() {
        fails(PasskeyFailure.BIOMETRIC_CANCELLED) { save(passkey(), opened().also { it.core.close() }) { PasskeyFailure.BIOMETRIC_CANCELLED } }
        nothingIsSaved()
        assertTrue(gate.leave())
        for (vault in listOf(opened(), null)) fails(PasskeyFailure.BIOMETRIC_CANCELLED) { save(passkey(), vault) }
        nothingIsSaved()
    }

    @Test fun aVaultThatIsNotActiveAnyMoreGetsNothing() {
        val vault = opened()
        copy.edit().putString("profile", "two").commit()
        fails(PasskeyFailure.SAVE_FAILED) { save(passkey(), vault) }
        assertEquals(0, asked)
        nothingIsSaved()
        fails(PasskeyFailure.SAVE_FAILED) { save(passkey(), null) }
        nothingIsSaved()
    }

    /** The vault is not the one that was opened any more, so nothing is taken for granted. */
    @Test fun aVaultWithANewMasterPasswordLeavesThePasskeyWaiting() {
        val vault = opened()
        write(vault(JSONObject(saved.getString("header")).put("salt", "changed")))
        save(passkey(), vault)
        assertEquals(emptyList<JSONArray>(), records())
        assertEquals(1, waiting().size)
    }

    @Test fun aDatabaseThatRefusesLeavesThePasskeyWaiting() {
        val vault = opened()
        write(change("vaults", listOf("one"), null))
        save(passkey(), vault)
        assertEquals(emptyList<JSONArray>(), records())
        write(vault())
        val other = opened()
        database.close()
        assertTrue(database.file.delete())
        save(passkey("lost"), other)
        assertEquals(2, waiting().size)
        assertFalse(database.file.exists())
    }

    @Test fun aRecordThatDoesNotOpenAgainIsNotSaved() {
        opened().core.use { core ->
            val envelope = core.sealRecord("f".repeat(32), 1, "{}".toByteArray())
            assertThrows(VaultCoreException::class.java) {
                database.add("one", "e".repeat(32), envelope, { true }) { core.openRecord("e".repeat(32), it) }
            }
        }
        nothingIsSaved()
    }
}
