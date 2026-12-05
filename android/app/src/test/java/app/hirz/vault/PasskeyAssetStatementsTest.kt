package app.hirz.vault

import java.net.InetAddress
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyAssetStatementsTest {
    @Test fun readsTheExactRpBeforeConsultingGoogle() {
        requirePasskeyAppLink(
            directCheck = {
                checkPasskeyStatementList("login.example.org", "app.example", "AB:CD") { url ->
                    assertEquals("https://login.example.org/.well-known/assetlinks.json", url.toString())
                    statements("app.example", "ab:cd")
                }
            },
            check = { error("A verified direct statement needs no Google check") },
        )
    }

    @Test fun unavailableDirectCheckCanUseGoogleButADenialCannot() {
        requirePasskeyAppLink({ AppLinkStatus.UNAVAILABLE }) { AppLinkStatus.LINKED }
        val denial = assertThrows(CredentialFailure::class.java) {
            requirePasskeyAppLink({ AppLinkStatus.NOT_LINKED }) { error("Must not override a direct denial") }
        }
        assertEquals(PasskeyFailureDetail.APP_LINK_MISSING, denial.detail)
    }

    @Test fun followsOnlyHttpsRedirectsOnTheSameOrigin() {
        val current = "https://example.org/.well-known/assetlinks.json".toHttpUrl()
        assertEquals("https://example.org/links.json", statementRedirect(current, "/links.json").toString())
        for (location in listOf("https://other.example.org/links.json", "http://example.org/links.json",
            "https://example.org:8443/links.json", "https://user@example.org/links.json")) {
            assertNull(location, statementRedirect(current, location))
        }
    }

    @Test fun clientDataKeepsTheNativeApkOriginAfterVerification() {
        val apkOrigin = "android:apk-key-hash:" + NativePasskeys.encode(ByteArray(32) { 0xfc.toByte() })
        val origin = passkeyOrigin(null, "example.org", { apkOrigin }) {
            requirePasskeyAppLink({ AppLinkStatus.LINKED }) { error("unexpected Google request") }
        }
        val data = org.json.JSONObject(passkeyClientData(true, "YQ", origin).decodeToString())
        assertEquals(apkOrigin, data.getString("origin"))
    }

    @Test fun directStatementsMustMatchThePackageSignerAndRelation() {
        for (document in listOf(
            statements("app.other", "AB:CD"),
            statements("app.example", "AA:AA"),
            statements("app.example", "AB:CD", "delegate_permission/common.unrelated"),
        )) {
            val denial = assertThrows(CredentialFailure::class.java) {
                requirePasskeyAppLink(
                    directCheck = { checkPasskeyStatementList("example.org", "app.example", "AB:CD") { document } },
                    check = { error("Must not override a direct denial") },
                )
            }
            assertEquals(PasskeyFailureDetail.APP_LINK_MISSING, denial.detail)
        }
    }

    @Test fun onlyPublicHttpsIncludesAreRead() {
        val result = checkPasskeyStatementList("example.org", "app.example", "AB:CD") { url ->
            when (url.host) {
                "example.org" -> JSONArray("""[
                    {"include":"http://example.net/statement.json"},
                    {"include":"https://127.0.0.1/statement.json"},
                    {"include":"https://example.net/statement.json"}
                ]""")
                "example.net" -> {
                    assertEquals("https://example.net/statement.json", url.toString())
                    statements("app.example", "AB:CD")
                }
                else -> error("Unexpected statement origin")
            }
        }
        assertEquals(AppLinkStatus.LINKED, result)
    }

    @Test fun blocksNonPublicDnsAnswers() {
        for (address in listOf("127.0.0.1", "10.0.0.1", "100.64.1.1", "169.254.169.254",
            "192.168.0.5", "198.18.0.1", "::1", "fc00::1", "fe80::1", "2002:7f00:1::1")) {
            assertFalse(address, isPublicStatementAddress(InetAddress.getByName(address)))
        }
        for (address in listOf("8.8.8.8", "2606:4700:4700::1111")) {
            assertTrue(address, isPublicStatementAddress(InetAddress.getByName(address)))
        }
    }

    private fun statements(
        packageName: String,
        fingerprint: String,
        relation: String = "delegate_permission/common.get_login_creds",
    ) = JSONArray("""[{
        "relation":["$relation"],
        "target":{
            "namespace":"android_app",
            "package_name":"$packageName",
            "sha256_cert_fingerprints":["$fingerprint"]
        }
    }]""")
}
