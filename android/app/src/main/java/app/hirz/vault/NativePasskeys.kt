package app.hirz.vault

import android.util.Base64
import org.json.JSONObject
import java.security.*
import java.security.interfaces.*
import java.security.spec.*
import java.math.BigInteger

internal object NativePasskeys {
    // Stable provider identity for new credentials. Keep this UUID across releases.
    internal const val AAGUID = "8f92fe5b-d775-4f7b-856c-e3c4187bb608"
    private fun aaguid(): ByteArray = java.util.UUID.fromString(AAGUID).let {
        java.nio.ByteBuffer.allocate(16).putLong(it.mostSignificantBits).putLong(it.leastSignificantBits).array()
    }
    fun encode(value: ByteArray): String = Base64.encodeToString(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    fun decode(value: String): ByteArray = Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    private fun fixed(value: BigInteger): ByteArray = value.toByteArray().takeLast(32).toByteArray().let { ByteArray(32 - it.size) + it }
    private fun auth(rp: String, flags: Int) = MessageDigest.getInstance("SHA-256").digest(rp.toByteArray()) + byteArrayOf(flags.toByte(),0,0,0,0)
    fun create(rp: String, user: JSONObject): Pair<JSONObject, JSONObject> {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val scalar = fixed((pair.private as ECPrivateKey).s)
        try {
            val id = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val point = (pair.public as ECPublicKey).w
            val cose = byteArrayOf(0xa5.toByte(),1,2,3,0x26,0x20,1,0x21,0x58,32) + fixed(point.affineX) +
                byteArrayOf(0x22,0x58,32) + fixed(point.affineY)
            val data = auth(rp, 0x45) + aaguid() + byteArrayOf(0,32) + id + cose
            val head = byteArrayOf(0xa3.toByte(),0x63) + "fmt".toByteArray() + byteArrayOf(0x64) + "none".toByteArray() +
                byteArrayOf(0x67) + "attStmt".toByteArray() + byteArrayOf(0xa0.toByte(),0x68) + "authData".toByteArray() + byteArrayOf(0x58,data.size.toByte())
            val key = JSONObject().put("rp",rp).put("id",encode(id)).put("handle",user.getString("id")).put("scalar",encode(scalar))
            val response = JSONObject().put("attestationObject",encode(head + data)).put("transports",org.json.JSONArray().put("internal"))
            return key to response
        } finally { scalar.fill(0); runCatching { pair.private.destroy() } }
    }
    fun sign(key: JSONObject, rp: String, hash: ByteArray): JSONObject {
        require(key.getString("rp") == rp && hash.size == 32)
        val scalar = decode(key.getString("scalar"))
        try {
            require(scalar.size == 32)
            val params = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }.getParameterSpec(ECParameterSpec::class.java)
            val privateKey = KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1,scalar),params))
            try {
                val data = auth(rp,5)
                val signature = Signature.getInstance("SHA256withECDSA").apply { initSign(privateKey); update(data); update(hash) }.sign()
                return JSONObject().put("authenticatorData",encode(data)).put("signature",encode(signature)).put("userHandle",key.getString("handle"))
            } finally { runCatching { privateKey.destroy() } }
        } finally { scalar.fill(0) }
    }
}
