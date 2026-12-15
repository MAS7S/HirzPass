package app.hirz.vault

import android.util.Base64
import java.math.BigInteger
import java.security.*
import java.security.interfaces.*
import java.security.spec.*
import org.bouncycastle.math.ec.rfc8032.Ed25519
import org.json.JSONArray
import org.json.JSONObject

internal object NativePasskeys {
    const val ES256 = -7
    const val EDDSA = -8
    const val RS256 = -257
    private const val VERIFIED = 0x05 // UP | UV after the device prompt
    private const val BACKUP_ELIGIBLE = 0x08 // No confirmed backup at creation.
    private const val ATTESTED = 0x40

    // Stable provider identity for new credentials. Keep this UUID across releases.
    internal const val AAGUID = "8f92fe5b-d775-4f7b-856c-e3c4187bb608"
    private fun aaguid(): ByteArray = java.util.UUID.fromString(AAGUID).let {
        java.nio.ByteBuffer.allocate(16).putLong(it.mostSignificantBits).putLong(it.leastSignificantBits).array()
    }
    fun encode(value: ByteArray): String = Base64.encodeToString(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    fun decode(value: String): ByteArray = Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    // All our keys are discoverable and verified, even when either is discouraged.
    // This provider is a platform authenticator and cannot fulfill a roaming-only request.
    fun algorithm(options: JSONObject): Int? {
        if (options.optJSONObject("authenticatorSelection")?.optString("authenticatorAttachment") == "cross-platform") return null
        val params = options.getJSONArray("pubKeyCredParams")
        if (params.length() == 0) return ES256
        for (param in params.objects()) {
            if (param.optString("type") != "public-key") continue
            val alg = param.opt("alg") as? Number ?: continue
            when (alg.toDouble()) {
                ES256.toDouble(), EDDSA.toDouble(), RS256.toDouble() -> return alg.toInt()
            }
        }
        return null
    }

    private fun auth(rp: String, flags: Int) = MessageDigest.getInstance("SHA-256").digest(rp.toByteArray()) +
        byteArrayOf(flags.toByte(), 0, 0, 0, 0)

    private fun unsigned(n: BigInteger) = n.toByteArray().let { if (it[0] == 0.toByte()) it.drop(1).toByteArray() else it }
    private fun fixed(n: BigInteger) = unsigned(n).let { ByteArray(32 - it.size) + it }

    // Definite-length CBOR byte strings. RSA modulus and authData exceed 255 bytes.
    private fun bytes(value: ByteArray): ByteArray {
        val n = value.size
        val head = when (n) {
            in 0..23 -> byteArrayOf((0x40 + n).toByte())
            in 24..255 -> byteArrayOf(0x58, n.toByte())
            in 256..65535 -> byteArrayOf(0x59, (n shr 8).toByte(), n.toByte())
            else -> error("Invalid CBOR length")
        }
        return head + value
    }

    private data class PublicMaterial(val cose: ByteArray, val spki: ByteArray)

    private fun generate(alg: Int, key: JSONObject): PublicMaterial {
        if (alg == EDDSA) {
            val seed = ByteArray(Ed25519.SECRET_KEY_SIZE)
            try {
                Ed25519.generatePrivateKey(SecureRandom(), seed)
                val x = ByteArray(Ed25519.PUBLIC_KEY_SIZE)
                Ed25519.generatePublicKey(seed, 0, x, 0)
                key.put("seed", encode(seed))
                val cose = byteArrayOf(0xa4.toByte(), 1, 1, 3, 0x27, 0x20, 6, 0x21) + bytes(x)
                // RFC 8410 SubjectPublicKeyInfo for id-Ed25519 (1.3.101.112).
                return PublicMaterial(cose, byteArrayOf(0x30, 42, 0x30, 5, 6, 3, 43, 101, 112, 3, 33, 0) + x)
            } finally { seed.fill(0) }
        }
        val pair = when (alg) {
            ES256 -> KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
            RS256 -> KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }
            else -> throw PasskeyFailure.ALG_UNSUPPORTED.error()
        }.generateKeyPair()
        try {
            val secret = if (alg == ES256) fixed((pair.private as ECPrivateKey).s) else pair.private.encoded
            try { key.put(if (alg == ES256) "scalar" else "pkcs8", encode(secret)) }
            finally { secret.fill(0) }
            if (alg == ES256) {
                val point = (pair.public as ECPublicKey).w
                val cose = byteArrayOf(0xa5.toByte(), 1, 2, 3, 0x26, 0x20, 1, 0x21) + bytes(fixed(point.affineX)) +
                    byteArrayOf(0x22) + bytes(fixed(point.affineY))
                return PublicMaterial(cose, pair.public.encoded)
            }
            val rsa = pair.public as RSAPublicKey
            val cose = byteArrayOf(0xa4.toByte(), 1, 3, 3, 0x39, 1, 0, 0x20) + bytes(unsigned(rsa.modulus)) +
                byteArrayOf(0x21) + bytes(unsigned(rsa.publicExponent))
            return PublicMaterial(cose, rsa.encoded)
        } finally { runCatching { pair.private.destroy() } }
    }

    fun create(rp: String, user: JSONObject, alg: Int = ES256): Pair<JSONObject, JSONObject> {
        val id = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val key = JSONObject().put("rp", rp).put("id", encode(id)).put("handle", user.getString("id")).put("alg", alg)
        val (cose, spki) = generate(alg, key)
        val data = auth(rp, VERIFIED or BACKUP_ELIGIBLE or ATTESTED) + aaguid() + byteArrayOf(0, 32) + id + cose
        // Attestation conveyance is a preference. No signature or certificate for fmt=none.
        val head = byteArrayOf(0xa3.toByte(), 0x63) + "fmt".toByteArray() + byteArrayOf(0x64) + "none".toByteArray() +
            byteArrayOf(0x67) + "attStmt".toByteArray() + byteArrayOf(0xa0.toByte(), 0x68) + "authData".toByteArray()
        val response = JSONObject().put("attestationObject", encode(head + bytes(data)))
            .put("authenticatorData", encode(data)).put("publicKeyAlgorithm", alg).put("publicKey", encode(spki))
            .put("transports", JSONArray().put("internal"))
        return key to response
    }

    private fun signature(key: JSONObject, message: ByteArray): ByteArray {
        val alg = if (key.has("alg")) key.getInt("alg") else ES256
        val field = when (alg) {
            ES256 -> "scalar"
            EDDSA -> "seed"
            RS256 -> "pkcs8"
            else -> throw PasskeyFailure.ALG_UNSUPPORTED.error()
        }
        val secret = decode(key.getString(field))
        try {
            require(alg == RS256 || secret.size == 32)
            if (alg == EDDSA) return ByteArray(Ed25519.SIGNATURE_SIZE).also {
                Ed25519.sign(secret, 0, message, 0, message.size, it, 0)
            }
            val privateKey = if (alg == RS256) {
                KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(secret))
            } else {
                val params = AlgorithmParameters.getInstance("EC").apply {
                    init(ECGenParameterSpec("secp256r1"))
                }.getParameterSpec(ECParameterSpec::class.java)
                KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1, secret), params))
            }
            try {
                return Signature.getInstance(if (alg == RS256) "SHA256withRSA" else "SHA256withECDSA")
                    .apply { initSign(privateKey); update(message) }.sign()
            } finally { runCatching { privateKey.destroy() } }
        } finally { secret.fill(0) }
    }

    fun sign(key: JSONObject, rp: String, hash: ByteArray): JSONObject {
        require(key.getString("rp") == rp && hash.size == 32)
        // Credentials created before algorithm tagging registered with BE=0.
        val data = auth(rp, if (key.has("alg")) VERIFIED or BACKUP_ELIGIBLE else VERIFIED)
        return JSONObject().put("authenticatorData", encode(data)).put("signature", encode(signature(key, data + hash)))
            .put("userHandle", key.getString("handle"))
    }
}
