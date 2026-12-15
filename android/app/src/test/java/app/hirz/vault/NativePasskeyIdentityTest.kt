package app.hirz.vault

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NativePasskeyIdentityTest {
    @Test fun newCredentialsCarryStableProviderIdentityAndStillSign() {
        val user = JSONObject().put("id", "fixture-user")
        repeat(2) {
            val (key, response) = NativePasskeys.create("example.com", user)
            val cbor = NativePasskeys.decode(response.getString("attestationObject"))
            val marker = "authData".toByteArray()
            val offset = (0..cbor.size - marker.size).first { start ->
                marker.indices.all { cbor[start + it] == marker[it] }
            } + marker.size
            assertEquals(0x58, cbor[offset].toInt() and 0xff)
            val length = cbor[offset + 1].toInt() and 0xff
            val auth = cbor.copyOfRange(offset + 2, offset + 2 + length)
            val uuid = java.util.UUID.fromString(NativePasskeys.AAGUID)
            val expected = java.nio.ByteBuffer.allocate(16)
                .putLong(uuid.mostSignificantBits).putLong(uuid.leastSignificantBits).array()
            assertArrayEquals(expected, auth.copyOfRange(37, 53))
            assertFalse(expected.all { it == 0.toByte() })
            assertEquals(0x4d, auth[32].toInt() and 0xff)
            // BE stays stable, and legacy keys retain BE=0.
            val assertion = NativePasskeys.sign(key, "example.com", ByteArray(32))
            val signed = NativePasskeys.decode(assertion.getString("authenticatorData"))
            assertEquals(37, signed.size)
            assertEquals(0x0d, signed[32].toInt() and 0xff)
            key.remove("alg")
            val old = NativePasskeys.sign(key, "example.com", ByteArray(32))
            assertEquals(5, NativePasskeys.decode(old.getString("authenticatorData"))[32].toInt())
        }
    }
}
