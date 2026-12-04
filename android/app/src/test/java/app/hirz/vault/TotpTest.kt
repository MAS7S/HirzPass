package app.hirz.vault

import com.google.common.io.BaseEncoding
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TotpTest {
    @Test fun rfc6238Vectors() {
        val seed = "1234567890".repeat(7)
        val keys = listOf(20, 32, 64).map { BaseEncoding.base32().omitPadding().encode(seed.take(it).toByteArray()) }
        val algorithms = listOf("SHA1", "SHA256", "SHA512")
        val vectors = mapOf(
            59L to listOf("94287082", "46119246", "90693936"),
            1111111109L to listOf("07081804", "68084774", "25091201"),
            1111111111L to listOf("14050471", "67062674", "99943326"),
            1234567890L to listOf("89005924", "91819424", "93441116"),
            2000000000L to listOf("69279037", "90698825", "38618901"),
            20000000000L to listOf("65353130", "77737706", "47863826")
        )
        for ((seconds, expected) in vectors) {
            algorithms.forEachIndexed { index, algorithm ->
                val uri = "otpauth://totp/Fixture?secret=${keys[index]}&digits=8&algorithm=$algorithm"
                assertEquals(expected[index], totp(uri, seconds * 1000))
            }
        }
    }

    @Test fun legacyAndCustomPeriod() {
        val key = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
        assertEquals("287082", totp(key.lowercase().chunked(4).joinToString(" ") + "=", 59000))
        assertEquals("287082", totp("otpauth://totp/Fixture?secret=$key&period=60", 118000))
        assertNull(totp("otpauth://hotp/Fixture?secret=$key", 0))
    }
}
