package app.hirz.vault

import android.content.pm.PackageInfo
import android.content.pm.SigningInfo
import android.content.pm.Signature as AppSignature
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.provider.CallingAppInfo
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyCeremonyTest {
    private val rp = "example.org"
    private val browser = "https://login.example.org"
    private val apk = "android:apk-key-hash:" + NativePasskeys.encode(ByteArray(32) { 1 })
    private val supplied = ByteArray(32) { it.toByte() }

    private fun options(vararg algorithms: Int) = JSONObject().apply {
        put("pubKeyCredParams", JSONArray().apply {
            for (alg in algorithms) put(JSONObject().put("type", "public-key").put("alg", alg))
        })
    }

    @Test fun negotiationSkipsUnknownEntriesAndRespectsPreferences() {
        for (alg in listOf(-7, -8, -257)) {
            assertEquals(alg, NativePasskeys.algorithm(options(-37, alg, -7)))
        }
        assertNull(NativePasskeys.algorithm(options(-35, -37)))
        assertEquals(-7, NativePasskeys.algorithm(options()))
        val invalid = JSONArray("""[{"type":"other","alg":-8},{"type":"public-key","alg":-7.1},null]""")
        assertNull(NativePasskeys.algorithm(JSONObject().put("pubKeyCredParams", invalid)))
        val selection = JSONObject().put("authenticatorAttachment", "cross-platform")
        assertNull(NativePasskeys.algorithm(options(-7).put("authenticatorSelection", selection)))
    }

    @Test fun browserOwnsClientBytesWhileNativeAppsCannotSubstituteAnOrigin() {
        for (create in listOf(false, true)) {
            val delegated = ceremonyClient(create, "YQ", browser, supplied)
            assertArrayEquals(supplied, delegated.hash)
            assertEquals("", delegated.json)
            for (origin in listOf(apk, browser)) {
                val local = ceremonyClient(create, "YQ==", origin, if (origin == apk) supplied else null)
                val bytes = NativePasskeys.decode(local.json)
                val kind = if (create) "webauthn.create" else "webauthn.get"
                val expected = """{"type":"$kind","challenge":"YQ","origin":"$origin","crossOrigin":false}"""
                assertArrayEquals(expected.toByteArray(), bytes)
                val data = JSONObject(bytes.decodeToString())
                assertEquals(origin, data.getString("origin"))
                assertEquals("YQ", data.getString("challenge"))
                assertEquals(if (create) "webauthn.create" else "webauthn.get", data.getString("type"))
                assertArrayEquals(MessageDigest.getInstance("SHA-256").digest(bytes), local.hash)
            }
        }
        assertThrows(IllegalArgumentException::class.java) { ceremonyClient(true, "YQ", browser, ByteArray(31)) }
        for (invalid in listOf("", "a", "YQ=", "YR", "YW!Jj")) {
            assertThrows(IllegalArgumentException::class.java) { ceremonyClient(false, invalid, apk, null) }
        }
    }

    @Test fun registrationAndAssertionRoundTripWithIndependentJcaVerification() {
        val algorithms = listOf(Triple(-7, "EC", "SHA256withECDSA"), Triple(-8, "Ed25519", "Ed25519"),
            Triple(-257, "RSA", "SHA256withRSA"))
        for ((alg, factory, verifier) in algorithms) {
            val (key, response) = NativePasskeys.create(rp, JSONObject().put("id", "dXNlcg"), alg)
            val id = key.getString("id")
            val auth = NativePasskeys.decode(response.getString("authenticatorData"))
            val cbor = NativePasskeys.decode(response.getString("attestationObject"))
            assertEquals(alg, response.getInt("publicKeyAlgorithm"))
            assertArrayEquals(MessageDigest.getInstance("SHA-256").digest(rp.toByteArray()), auth.copyOfRange(0, 32))
            assertEquals(0x4d, auth[32].toInt())
            assertEquals(id, NativePasskeys.encode(auth.copyOfRange(55, 87)))
            fun hex(value: String) = value.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            val head = hex("a363666d74646e6f6e656761747453746d74a0686175746844617461")
            val len = if (alg == -257) byteArrayOf(0x59, 1, (auth.size - 256).toByte()) else byteArrayOf(0x58, auth.size.toByte())
            assertArrayEquals(head + len + auth, cbor)

            val publicKey = KeyFactory.getInstance(factory).generatePublic(X509EncodedKeySpec(
                NativePasskeys.decode(response.getString("publicKey"))))
            val cose = when (alg) {
                -7 -> {
                    val point = publicKey.encoded.takeLast(64).toByteArray()
                    hex("a5010203262001215820") + point.copyOfRange(0, 32) + hex("225820") + point.copyOfRange(32, 64)
                }
                -8 -> hex("a4010103272006215820") + publicKey.encoded.takeLast(32).toByteArray()
                else -> {
                    val rsa = publicKey as java.security.interfaces.RSAPublicKey
                    hex("a401030339010020590100") + rsa.modulus.toByteArray().takeLast(256).toByteArray() +
                        hex("2143") + rsa.publicExponent.toByteArray()
                }
            }
            assertArrayEquals(cose, auth.copyOfRange(87, auth.size))
            val assertion = NativePasskeys.sign(key, rp, supplied)
            val data = NativePasskeys.decode(assertion.getString("authenticatorData"))
            assertEquals(37, data.size)
            assertEquals(0x0d, data[32].toInt())
            val signature = NativePasskeys.decode(assertion.getString("signature"))
            fun verify(hash: ByteArray) = Signature.getInstance(verifier).apply {
                initVerify(publicKey)
                update(data)
                update(hash)
            }.verify(signature)
            assertTrue(verify(supplied))
            assertFalse(verify(ByteArray(32)))
            assertThrows(IllegalArgumentException::class.java) { NativePasskeys.sign(key, "other.org", supplied) }
            assertThrows(IllegalArgumentException::class.java) { NativePasskeys.sign(key, rp, ByteArray(33)) }
        }
    }

    @Test fun selectionAttestationAndClientOnlyExtensionMatrix() {
        val (key, response) = NativePasskeys.create(rp, JSONObject().put("id", "YQ"))
        val client = ceremonyClient(true, "YQ", apk, null)
        for (rk in listOf("required", "preferred", "discouraged")) {
            for (uv in listOf("required", "preferred", "discouraged")) {
                for (att in listOf("none", "direct", "indirect", "enterprise")) {
                    val request = options(-7).put("attestation", att)
                        .put("authenticatorSelection", JSONObject().put("residentKey", rk)
                            .put("userVerification", uv).put("authenticatorAttachment", "platform"))
                        .put("extensions", JSONObject().put("credProps", true).put("future", true))
                    assertEquals(-7, NativePasskeys.algorithm(request))
                    val encoded = credentialResponse(true, request, key.getString("id"), response, client)
                    val json = JSONObject(CreatePublicKeyCredentialResponse(encoded).registrationResponseJson)
                    assertEquals(json.getString("id"), json.getString("rawId"))
                    assertEquals("platform", json.getString("authenticatorAttachment"))
                    val extensions = json.getJSONObject("clientExtensionResults")
                    assertEquals(1, extensions.length())
                    assertTrue(extensions.getJSONObject("credProps").getBoolean("rk"))
                }
            }
        }
        for (create in listOf(true, false)) {
            val json = JSONObject(credentialResponse(create, options(-7), "id", JSONObject(), client))
            assertEquals(0, json.getJSONObject("clientExtensionResults").length())
        }
    }

    @Test fun frameworkIdentitySurvivesPackageVisibilityButNotCertificateMismatch() {
        val context = RuntimeEnvironment.getApplication()
        val pkg = "org.example.nativeapp"
        val cert = "native app signing certificate".toByteArray()
        fun signing(bytes: ByteArray) = SigningInfo().also {
            shadowOf(it).setSignatures(arrayOf(AppSignature(bytes)))
        }
        val caller = CallingAppInfo(pkg, signing(cert), null)
        assertNull(context.browserOrigin(caller))
        val hash = MessageDigest.getInstance("SHA-256").digest(cert)
        assertArrayEquals(hash, context.passkeyCallerSigningHash(caller))
        shadowOf(context.packageManager).installPackage(PackageInfo().apply {
            packageName = pkg
            signingInfo = signing(cert)
        })
        assertArrayEquals(hash, context.passkeyCallerSigningHash(caller))
        val other = CallingAppInfo(pkg, signing(byteArrayOf(1, 2, 3)), null)
        val error = assertThrows(CredentialFailure::class.java) { context.passkeyCallerSigningHash(other) }
        assertEquals(PasskeyFailureDetail.APP_SIGNER_MISMATCH, error.detail)
    }

    /** Some websites and apps write null where WebAuthn lets them leave a field out. */
    @Test fun aFieldThatIsNullCountsAsLeftOut() {
        val options = JSONObject("""{"rp":{"id":null},"rpId":null}""")
        for (create in listOf(true, false)) assertEquals("login.example.org", requestRpId(options, create) { browser })
        fun account(user: String) = passkeyAccount(rp, JSONObject(user), JSONObject(), 1).let { it.getString("title") to it.getString("username") }
        assertEquals("Person" to "me", account("""{"name":"me","displayName":"Person"}"""))
        for (none in listOf(""""displayName":null""", """"displayName":" """", """"id":"YQ"""")) assertEquals("me" to "me", account("""{"name":"me",$none}"""))
        for (none in listOf("{}", """{"name":null,"displayName":null}""")) assertEquals(rp to "", account(none))
        assertEquals("Person" to "", account("""{"name":null,"displayName":"Person"}"""))
    }

    @Test fun exactAppBindingAndRpChecks() {
        assertEquals(rp, passkeyRpId("EXAMPLE.ORG"))
        val noId = JSONObject().put("rp", JSONObject())
        for (create in listOf(true, false)) {
            assertEquals("login.example.org", requestRpId(noId, create) { browser })
            for (origin in listOf(apk, "http://example.org", null)) {
                assertThrows(CredentialFailure::class.java) { requestRpId(noId, create) { origin } }
            }
        }
        assertEquals(rp, requestRpId(JSONObject().put("rpId", "EXAMPLE.ORG"), false) { error("explicit RP") })
        for (bad in listOf("org", "co.uk", "github.io", "127.0.0.1", "https://example.org", "example.org:443", "a..org")) {
            assertThrows(CredentialFailure::class.java) { passkeyRpId(bad) }
        }
        val cert = List(32) { "AB" }.joinToString(":")
        val statements = JSONArray("""[{"relation":["delegate_permission/common.get_login_creds"],
            "target":{"namespace":"android_app","package_name":"org.example",
            "sha256_cert_fingerprints":["00","${"ab".repeat(32)}"]}}]""")
        fun check(pkg: String, fingerprint: String) = checkPasskeyStatementList(rp, pkg, fingerprint) { statements }
        assertEquals(AppLinkStatus.LINKED, check("org.example", cert))
        assertEquals(AppLinkStatus.NOT_LINKED, check("org.example.other", cert))
        assertEquals(AppLinkStatus.NOT_LINKED, check("org.example", cert.replaceFirst("AB", "AC")))
        val descriptors = JSONObject("""{"allowCredentials":[{"type":"public-key","id":"YQ=="}]}""")
        assertTrue(descriptors.permits("allowCredentials", "YQ"))
        assertFalse(descriptors.permits("allowCredentials", "Yg"))
    }
}
