package app.hirz.vault

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Reads vaults with made-up data that the web app sealed: tests/fixtures/native-core-web.json. */
@RunWith(AndroidJUnit4::class)
class VaultCoreTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val vaults = instrumentation.context.assets.open("native-core-web.json").bufferedReader().use {
        JSONArray(it.readText()).objects()
    }
    private val today = vaults.first()

    /** Some tests leave vaults to Java, which cleans them up at any time. The next test needs the places. */
    @After fun closeForgottenVaults() = VaultCore.closeAll()

    private fun JSONArray.objects() = List(length()) { getJSONObject(it) }
    private fun decode(text: String) = Base64.decode(text, Base64.URL_SAFE)
    private fun password(vault: JSONObject) = vault.getString("password").toByteArray()
    private fun byPassword(vault: JSONObject) = VaultCore.unlockWithPassword(password(vault), vault.getString("header"))
    private fun byDevice(vault: JSONObject) = VaultCore.unlockWithDevice(
        decode(vault.getString("deviceSecret")), vault.getString("header"), vault.getString("deviceEnvelope"))

    private fun expected(record: JSONObject) = when {
        record.has("bytes") -> decode(record.getString("bytes"))
        record.isNull("text") -> null
        else -> record.getString("text").toByteArray()
    }

    private fun fails(message: String, block: () -> Unit) {
        val error = assertThrows(VaultCoreException::class.java) { block() }
        assertTrue("$error", error.message.orEmpty().contains(message))
    }

    @Test fun isUsableInTheDebugApp() = assertTrue(VaultCore.usable())

    @Test fun opensEveryRecordOfTheWebApp() {
        assertEquals(2, vaults.size)
        assertTrue(today.getJSONArray("refused").length() > 0)
        for (vault in vaults) {
            assertTrue(vault.getJSONArray("records").length() > 0)
            val sessions = listOfNotNull(byPassword(vault), if (vault.has("deviceSecret")) byDevice(vault) else null)
            for (session in sessions) session.use { core ->
                for (record in vault.getJSONArray("records").objects()) {
                    val opened = core.openRecord(record.getString("id"), record.getString("envelope"))
                    assertArrayEquals(record.getString("name"), expected(record), opened)
                }
                for (record in vault.getJSONArray("refused").objects()) {
                    assertThrows(record.getString("name"), VaultCoreException::class.java) {
                        core.openRecord(record.getString("id"), record.getString("envelope"))
                    }
                }
            }
        }
    }

    /** Gradle copies the result from the device, and tests/native-core.test.mjs opens it with the browser WASM. */
    @Test fun sealsEveryRecordForTheWebApp() {
        for (vault in vaults) byPassword(vault).use { core ->
            for (record in vault.getJSONArray("records").objects()) {
                val id = record.getString("id")
                val envelope = record.getString("envelope")
                val revision = JSONObject(envelope).getLong("revision")
                val sealed = expected(record)?.let { core.sealRecord(id, revision, it) } ?: core.sealDeletion(id, revision)
                assertNotEquals(envelope, sealed)
                assertEquals(revision, JSONObject(sealed).getLong("revision"))
                assertArrayEquals(record.getString("name"), expected(record), core.openRecord(id, sealed))
                record.put("envelope", sealed)
            }
            // One changed character in what Android sealed: refused here, and by the web app.
            val first = vault.getJSONArray("records").getJSONObject(0)
            val id = first.getString("id")
            val parts = JSONObject(first.getString("envelope"))
            val refused = listOf("nonce", "ciphertext").map { field ->
                val value = parts.getString(field)
                val changed = first.getString("envelope").replace(value, (if (value[0] == 'A') "B" else "A") + value.drop(1))
                fails("authentication failed") { core.openRecord(id, changed) }
                JSONObject().put("name", "changed $field").put("id", id).put("envelope", changed)
            }
            vault.put("refused", JSONArray(refused))
        }
        val output = InstrumentationRegistry.getArguments().getString("additionalTestOutputDir")
        assertTrue("Run this test with Gradle", output != null)
        File(output, "native-core-android.json").writeText(JSONArray(vaults).toString())
    }

    @Test fun wipesEverySecretAlsoAfterAFailure() {
        val header = today.getString("header")
        val good = password(today)
        VaultCore.unlockWithPassword(good, header).use { core ->
            val payload = "{\"title\":\"made up\"}".toByteArray()
            val id = VaultCore.newRecordId()
            core.sealRecord(id, 1, payload)
            assertWiped(payload)
            val refused = "{\"title\":\"made up\"}".toByteArray()
            fails("invalid record revision") { core.sealRecord(id, 1L shl 32, refused) }
            assertWiped(refused)
            val large = ByteArray(32 * 1024 + 1) { 1 }
            fails("length is out of range") { core.sealRecord(id, 1, large) }
            assertWiped(large)
        }
        assertWiped(good)

        val wrong = "another long password".toByteArray()
        fails("authentication failed") { VaultCore.unlockWithPassword(wrong, header) }
        assertWiped(wrong)
        val broken = password(today)
        fails("invalid vault data") { VaultCore.unlockWithPassword(broken, "{}") }
        assertWiped(broken)
        for (size in listOf(31, 32)) {
            val secret = ByteArray(size) { 8 }
            assertThrows(VaultCoreException::class.java) {
                VaultCore.unlockWithDevice(secret, header, today.getString("deviceEnvelope"))
            }
            assertWiped(secret)
        }
    }

    private fun assertWiped(secret: ByteArray) = assertTrue(secret.all { it == 0.toByte() })

    @Test fun aClosedVaultStaysClosedAndOthersStayOpen() {
        val record = today.getJSONArray("records").getJSONObject(0)
        val id = record.getString("id")
        val envelope = record.getString("envelope")
        byDevice(today).use { other ->
            lateinit var closed: VaultCore
            assertThrows(IllegalStateException::class.java) {
                byDevice(today).use { closed = it; error("something else failed") }
            }
            closed.close()
            fails("vault is locked") { closed.openRecord(id, envelope) }
            fails("vault is locked") { closed.sealDeletion(id, 1) }
            val payload = byteArrayOf(1)
            fails("vault is locked") { closed.sealRecord(id, 1, payload) }
            assertWiped(payload)
            assertArrayEquals(expected(record), other.openRecord(id, envelope))
        }
    }

    @Test fun closingWhileOtherThreadsWorkIsSafe() {
        val record = today.getJSONArray("records").getJSONObject(0)
        val (id, envelope) = record.getString("id") to record.getString("envelope")
        val core = byDevice(today)
        val problems = Collections.synchronizedList(mutableListOf<Throwable>())
        val sealed = Collections.synchronizedList(mutableListOf<String>())
        // Half of them open and half of them seal, until the vault is closed under them. Both must be at work by then.
        val working = List(2) { CountDownLatch(2 * 20) }
        val threads = List(4) { number ->
            Thread {
                try {
                    while (true) {
                        if (number % 2 == 0) {
                            assertArrayEquals(expected(record), core.openRecord(id, envelope))
                        } else {
                            val payload = requireNotNull(expected(record))
                            try {
                                sealed += core.sealRecord(id, 1, payload)
                            } finally {
                                assertWiped(payload)
                            }
                        }
                        working[number % 2].countDown()
                    }
                } catch (error: Throwable) {
                    if (error !is VaultCoreException || error.message != "vault is locked") problems += error
                }
            }.apply { isDaemon = true; start() }
        }
        for (kind in working) assertTrue(kind.await(30, TimeUnit.SECONDS))
        core.close()
        threads.forEach { it.join(30_000) }
        assertFalse(threads.any(Thread::isAlive))
        assertEquals(emptyList<Throwable>(), problems)
        assertTrue(sealed.isNotEmpty())
        byDevice(today).use { other ->
            for (text in sealed) assertArrayEquals(expected(record), other.openRecord(id, text))
        }
    }

    /** The library keeps at most 16 vaults, so this only works when Java closes the ones that nobody closed. */
    @Test fun aForgottenVaultIsClosed() {
        val record = today.getJSONArray("records").getJSONObject(0)
        byDevice(today).use { kept ->
            repeat(5) {
                repeat(10) { openAfterCleaning() }
            }
            assertArrayEquals(expected(record), kept.openRecord(record.getString("id"), record.getString("envelope")))
        }
    }

    private fun openAfterCleaning() {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30)
        while (System.nanoTime() < deadline) {
            try {
                byDevice(today)
                return
            } catch (error: VaultCoreException) {
                assertEquals("too many open vaults", error.message)
                Runtime.getRuntime().gc()
                System.runFinalization()
                Thread.sleep(20)
            }
        }
        throw AssertionError("Forgotten vaults stay open")
    }

    /** Nobody holds these vaults but their own call, while Java cleans up all the time. */
    @Test fun aVaultIsNotCleanedUpDuringItsOwnCall() {
        val record = today.getJSONArray("records").getJSONObject(0)
        val (id, envelope) = record.getString("id") to record.getString("envelope")
        val done = AtomicBoolean()
        val cleaner = Thread {
            while (!done.get()) {
                Runtime.getRuntime().gc()
                System.runFinalization()
            }
        }.apply { isDaemon = true; start() }
        try {
            repeat(200) {
                val core = try { byDevice(today) } catch (error: VaultCoreException) {
                    assertEquals("too many open vaults", error.message)
                    Thread.sleep(20)
                    null
                }
                if (core != null) when (it % 3) {
                    0 -> assertArrayEquals(expected(record), core.openRecord(id, envelope))
                    1 -> assertNotEquals(envelope, core.sealRecord(id, 1, requireNotNull(expected(record))))
                    else -> assertNotEquals(envelope, core.sealDeletion(id, 1))
                }
            }
        } finally {
            done.set(true)
            cleaner.join(30_000)
        }
    }

    @Test fun closingAllLocksEveryVaultAndNewOnesOpen() {
        val record = today.getJSONArray("records").getJSONObject(0)
        val (id, envelope) = record.getString("id") to record.getString("envelope")
        val open = List(3) { byDevice(today) }
        VaultCore.closeAll()
        for (core in open) {
            fails("vault is locked") { core.openRecord(id, envelope) }
            core.close()
        }
        VaultCore.closeAll()
        byDevice(today).use { assertArrayEquals(expected(record), it.openRecord(id, envelope)) }
    }

    @Test fun closingAllWhileVaultsOpenAndWorkIsSafe() {
        val record = today.getJSONArray("records").getJSONObject(0)
        val (id, envelope) = record.getString("id") to record.getString("envelope")
        val problems = Collections.synchronizedList(mutableListOf<Throwable>())
        val threads = List(4) {
            Thread {
                repeat(100) {
                    try {
                        byDevice(today).use { core -> assertArrayEquals(expected(record), core.openRecord(id, envelope)) }
                    } catch (error: Throwable) {
                        if (error !is VaultCoreException || error.message != "vault is locked") problems += error
                    }
                }
            }.apply { isDaemon = true; start() }
        }
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60)
        while (threads.any(Thread::isAlive) && System.nanoTime() < deadline) VaultCore.closeAll()
        assertFalse(threads.any(Thread::isAlive))
        assertEquals(emptyList<Throwable>(), problems)
        byDevice(today).use { assertArrayEquals(expected(record), it.openRecord(id, envelope)) }
    }

    @Test fun refusesInputsThatAreTooLong() {
        val header = today.getString("header")
        val long = " ".repeat(1 shl 20)
        val password = ByteArray(1025) { 'x'.code.toByte() }
        fails("length is out of range") { VaultCore.unlockWithPassword(password, header) }
        assertWiped(password)
        val secret = ByteArray(33) { 7 }
        fails("length is out of range") { VaultCore.unlockWithDevice(secret, header, today.getString("deviceEnvelope")) }
        assertWiped(secret)
        fails("length is out of range") { VaultCore.unlockWithPassword(password(today), header + long) }
        fails("length is out of range") {
            VaultCore.unlockWithDevice(decode(today.getString("deviceSecret")), header, long)
        }
        byDevice(today).use { core ->
            val id = VaultCore.newRecordId()
            fails("length is out of range") { core.openRecord(id, long) }
            fails("length is out of range") { core.openRecord(long, "{}") }
            fails("length is out of range") { core.sealDeletion(long, 1) }
            val payload = byteArrayOf(1)
            fails("length is out of range") { core.sealRecord(long, 1, payload) }
            assertWiped(payload)
        }
    }

    @Test fun newIdsHaveTheFormOfTheWebApp() {
        val ids = List(50) { VaultCore.newRecordId() }
        assertTrue(ids.all { Regex("[0-9a-f]{32}").matches(it) })
        assertEquals(ids.size, ids.toSet().size)
        assertFalse(ids.any { it.all { digit -> digit == '0' } })
        assertNull(ids.find { it.length != 32 })
    }
}
