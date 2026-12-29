package app.hirz.vault

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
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

    @Test fun opensEveryRecordOfTheWebApp() {
        assertEquals(2, vaults.size)
        for (vault in vaults) {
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
                assertArrayEquals(record.getString("name"), expected(record), core.openRecord(id, sealed))
                record.put("envelope", sealed)
            }
            vault.put("refused", JSONArray())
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

    @Test fun severalThreadsCanUseAndCloseOneVault() {
        val record = today.getJSONArray("records").getJSONObject(0)
        val core = byDevice(today)
        val problems = java.util.Collections.synchronizedList(mutableListOf<Throwable>())
        val threads = List(4) { number ->
            Thread {
                try {
                    repeat(200) { round ->
                        if (number == 0 && round == 100) core.close()
                        assertArrayEquals(expected(record), core.openRecord(record.getString("id"), record.getString("envelope")))
                    }
                } catch (error: VaultCoreException) {
                    if (error.message != "vault is locked") problems += error
                } catch (error: Throwable) {
                    problems += error
                }
            }
        }
        threads.forEach(Thread::start)
        threads.forEach(Thread::join)
        assertEquals(emptyList<Throwable>(), problems)
        fails("vault is locked") { core.sealDeletion(record.getString("id"), 1) }
    }

    @Test fun newIdsHaveTheFormOfTheWebApp() {
        val ids = List(50) { VaultCore.newRecordId() }
        assertTrue(ids.all { Regex("[0-9a-f]{32}").matches(it) })
        assertEquals(ids.size, ids.toSet().size)
        assertFalse(ids.any { it.all { digit -> digit == '0' } })
        assertNull(ids.find { it.length != 32 })
    }
}
