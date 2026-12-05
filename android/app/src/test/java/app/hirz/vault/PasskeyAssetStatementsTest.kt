package app.hirz.vault

import java.net.InetAddress
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyAssetStatementsTest {
    @Test fun fallsBackToTheExactRpWhenGoogleCannotVerify() {
        requirePasskeyAppLink(
            directCheck = {
                checkPasskeyStatementList("login.example.org", "app.example", "AB:CD") { url ->
                    assertEquals("https://login.example.org/.well-known/assetlinks.json", url.toString())
                    statements("app.example", "ab:cd")
                }
            },
            check = { AppLinkStatus.UNAVAILABLE },
        )
    }

    @Test fun aDefinitiveGoogleResultDoesNotUseTheDirectCheck() {
        requirePasskeyAppLink({ error("Unexpected direct request") }) { AppLinkStatus.LINKED }
        val denial = assertThrows(CredentialFailure::class.java) {
            requirePasskeyAppLink({ error("Unexpected direct request") }) { AppLinkStatus.NOT_LINKED }
        }
        assertEquals(PasskeyFailureDetail.APP_LINK_MISSING, denial.detail)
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
                    check = { AppLinkStatus.UNAVAILABLE },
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
