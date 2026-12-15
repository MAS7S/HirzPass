package app.hirz.vault

import java.io.File
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyInteropTest {
    @Test fun androidAndWasmSignEachOthersCredentials() {
        val repo = File(requireNotNull(System.getProperty("hirz.repo")))
        assumeTrue("Build the browser WASM before testing interop", File(repo, "web/wasm/vault_bg.wasm").isFile)
        val rp = "example.org"
        val user = JSONObject().put("id", "dXNlcg")
        val origin = "android:apk-key-hash:" + NativePasskeys.encode(ByteArray(32) { 1 })
        val create = ceremonyClient(true, "Y3JlYXRl", origin, null)
        val client = ceremonyClient(false, "YWJj", origin, null)
        val algorithms = listOf(Triple(-7, "EC", "SHA256withECDSA"), Triple(-8, "Ed25519", "Ed25519"),
            Triple(-257, "RSA", "SHA256withRSA"))
        val fixtures = JSONArray()
        for ((alg, _, _) in algorithms) {
            val (key, response) = NativePasskeys.create(rp, user, alg)
            val registration = credentialResponse(true, JSONObject(), key.getString("id"), response, create)
            fixtures.put(JSONObject().put("key", key).put("registration", JSONObject(registration)))
        }

        // Never write private fixture keys to files, command lines or test logs.
        val process = ProcessBuilder("node", "tests/passkey-interop.mjs").directory(repo)
            .redirectError(ProcessBuilder.Redirect.INHERIT).start()
        val result = try {
            val stdout = CompletableFuture.supplyAsync { process.inputStream.bufferedReader().use { it.readText() } }
            process.outputStream.bufferedWriter().use {
                it.write(JSONObject().put("fixtures", fixtures).put("clientDataJSON", client.json).toString())
            }
            assertTrue("WASM interop timed out", process.waitFor(90, TimeUnit.SECONDS))
            assertEquals("WASM interop failed", 0, process.exitValue())
            JSONArray(stdout.get(5, TimeUnit.SECONDS))
        } finally {
            if (process.isAlive) process.destroyForcibly()
        }

        assertEquals(algorithms.size, result.length())
        for ((index, algorithm) in algorithms.withIndex()) {
            val (alg, factory, verifier) = algorithm
            val row = result.getJSONObject(index)
            val key = row.getJSONObject("key")
            assertEquals(alg, key.getInt("alg"))
            val publicKey = KeyFactory.getInstance(factory).generatePublic(
                X509EncodedKeySpec(NativePasskeys.decode(row.getString("publicKey"))))
            val assertion = NativePasskeys.sign(key, rp, client.hash)
            assertEquals(user.getString("id"), assertion.getString("userHandle"))
            val data = NativePasskeys.decode(assertion.getString("authenticatorData"))
            assertEquals(0x0d, data[32].toInt())
            val signature = Signature.getInstance(verifier).apply {
                initVerify(publicKey)
                update(data)
                update(client.hash)
            }
            assertTrue(signature.verify(NativePasskeys.decode(assertion.getString("signature"))))
        }
    }
}
