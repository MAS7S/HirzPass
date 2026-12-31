package app.hirz.vault

import android.app.Activity
import android.content.pm.Signature
import androidx.credentials.exceptions.*
import androidx.credentials.exceptions.domerrors.*
import androidx.credentials.exceptions.publickeycredential.CreatePublicKeyCredentialDomException
import androidx.credentials.provider.CallingAppInfo
import androidx.credentials.provider.PendingIntentHandler
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PasskeyFailureTest {
    @Test fun eachFailureFinishesWithAnAndroidXResult() {
        val expected = mapOf(
            PasskeyFailure.ORIGIN_NOT_ALLOWED to SecurityError::class.java,
            PasskeyFailure.RPID_INVALID to SecurityError::class.java,
            PasskeyFailure.ALG_UNSUPPORTED to NotSupportedError::class.java,
            PasskeyFailure.CREDENTIAL_EXISTS to InvalidStateError::class.java,
            PasskeyFailure.INVALID_REQUEST to DataError::class.java,
            PasskeyFailure.UNLOCK_FAILED to NotAllowedError::class.java
        )
        for (reason in PasskeyFailure.values()) {
            val activity = Robolectric.buildActivity(SiteCredentialAuth::class.java).create().get()
            activity.fail(reason)
            val shadow = shadowOf(activity)
            // Nobody has to press anything before the answer is there. Only the window waits.
            val dialog = activity.explanation
            assertEquals(reason == PasskeyFailure.BIOMETRIC_CANCELLED, dialog == null)
            if (dialog != null) {
                assertFalse(activity.isFinishing)
                assertTrue(PendingIntentHandler.retrieveCreateCredentialException(shadow.resultIntent) != null)
                dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).performClick()
                shadowOf(android.os.Looper.getMainLooper()).idle()
            }
            assertTrue(activity.isFinishing)
            assertEquals(Activity.RESULT_OK, shadow.resultCode)
            val error = PendingIntentHandler.retrieveCreateCredentialException(shadow.resultIntent)
            when (reason) {
                PasskeyFailure.BIOMETRIC_CANCELLED -> assertTrue(error is CreateCredentialCancellationException)
                PasskeyFailure.SAVE_FAILED, PasskeyFailure.UNKNOWN -> assertTrue(error is CreateCredentialUnknownException)
                else -> assertEquals(expected.getValue(reason), (error as CreatePublicKeyCredentialDomException).domError.javaClass)
            }
        }
    }

    private fun explained(reason: PasskeyFailure, detail: PasskeyFailureDetail? = null, diagnostics: DalDiagnostics? = null): String {
        val intent = android.content.Intent().putExtra("host", "example.org")
        val activity = Robolectric.buildActivity(SiteCredentialAuth::class.java, intent).create().get()
        activity.fail(reason, detail, diagnostics)
        return activity.explanation!!.findViewById<android.widget.TextView>(android.R.id.message).text.toString()
    }

    @Test fun theOwnerReadsWhyThereIsNoPasskeyAndTheCodeBelow() {
        assertEquals("You already have a passkey for this account in HirzPass.\n\nCREDENTIAL_EXISTS", explained(PasskeyFailure.CREDENTIAL_EXISTS))
        val other = explained(PasskeyFailure.ORIGIN_NOT_ALLOWED, PasskeyFailureDetail.WEB_ORIGIN_MISMATCH,
            DalDiagnostics().apply { report(DalIssue(DalSource.RELATED, DalProblem.HTTP, 404)) })
        assertTrue(other, "this website may use passkeys of example.org" in other)
        assertFalse("another try cannot help", "connection" in other)
        val offline = explained(PasskeyFailure.ORIGIN_NOT_ALLOWED, PasskeyFailureDetail.WEB_ORIGIN_MISMATCH,
            DalDiagnostics().apply { report(DalIssue(DalSource.RELATED, DalProblem.DNS)) })
        assertTrue(offline, "of example.org. Check your connection and try again.\n\n" in offline)
        assertTrue(other, other.endsWith("\n\nWEB_ORIGIN_MISMATCH (RELATED_HTTP_404)"))
        for (reason in PasskeyFailure.values().filter { it != PasskeyFailure.BIOMETRIC_CANCELLED }) {
            for (detail in PasskeyFailureDetail.values().toList() + null) assertFalse("%" in explained(reason, detail))
        }
    }

    @Test @Config(qualifiers = "ar") fun theReasonIsInTheLanguageOfThePhone() {
        val text = explained(PasskeyFailure.CREDENTIAL_EXISTS)
        assertTrue(text, text.startsWith("لديك مفتاح مرور"))
    }

    @Test fun preservesExactDelegatedOriginInClientData() {
        val delegated = "https://login.example.org:443/"
        val origin = passkeyOrigin(delegated, "example.org",
            { error("web origin must not derive an APK identity") },
            { error("web origin must not require an APK association") })
        for (create in listOf(true, false)) {
            val json = org.json.JSONObject(passkeyClientData(create, "YQ", origin).decodeToString())
            assertEquals(delegated, json.getString("origin"))
        }
    }

    @Test fun acceptsOnlyTheLinkedSigningIdentityForNativeOrigins() {
        val expected = "android:apk-key-hash:fixture"
        var checks = 0
        assertEquals(expected, passkeyOrigin(null, "example.org", { expected }, { checks++ }))
        assertEquals(expected, passkeyOrigin(expected, "example.org", { expected }, { checks++ }))
        assertEquals(2, checks)
        for (origin in listOf("android:apk-key-hash:another", "https://example.org.attacker.test")) {
            val error = assertThrows(CredentialFailure::class.java) {
                passkeyOrigin(origin, "example.org", { expected }, { error("mismatched origin") })
            }
            assertEquals(PasskeyFailure.ORIGIN_NOT_ALLOWED, error.reason)
        }
    }

    @Test fun verifiesTheSameRpPackageAndSignerWithTheAndroidAppLinkRelation() {
        val relations = mutableListOf<String>()
        requirePasskeyAppLink { relation ->
            relations.add(relation)
            val endpoint = passkeyAppLinkEndpoint("login.example.org", "app.example", "12:34", relation)
            assertEquals("digitalassetlinks.googleapis.com", endpoint.host)
            assertEquals("https://login.example.org", endpoint.getQueryParameter("source.web.site"))
            assertEquals("app.example", endpoint.getQueryParameter("target.android_app.package_name"))
            assertEquals("12:34", endpoint.getQueryParameter("target.android_app.certificate.sha256_fingerprint"))
            assertEquals(relation, endpoint.getQueryParameter("relation"))
            if (relation.endsWith("/common.handle_all_urls")) AppLinkStatus.LINKED else AppLinkStatus.NOT_LINKED
        }
        assertEquals(listOf("delegate_permission/common.get_login_creds", "delegate_permission/common.handle_all_urls"), relations)
    }

    @Test fun distinguishesUnverifiedLinksFromMissingLinksAndRejectsBoth() {
        val missing = assertThrows(CredentialFailure::class.java) {
            requirePasskeyAppLink { AppLinkStatus.NOT_LINKED }
        }
        assertEquals(PasskeyFailure.ORIGIN_NOT_ALLOWED, missing.reason)
        assertEquals(PasskeyFailureDetail.APP_LINK_MISSING, missing.detail)
        val unavailable = assertThrows(CredentialFailure::class.java) {
            requirePasskeyAppLink { AppLinkStatus.UNAVAILABLE }
        }
        assertEquals(PasskeyFailureDetail.APP_LINK_UNAVAILABLE, unavailable.detail)
    }

    @Test fun acceptsOnlyAnExplicitPositiveDigitalAssetLinksResponse() {
        assertEquals(AppLinkStatus.LINKED, appLinkStatus(org.json.JSONObject("""{"linked":true}""")))
        assertEquals(AppLinkStatus.NOT_LINKED, appLinkStatus(org.json.JSONObject("""{"maxAge":"60s"}""")))
        assertEquals(AppLinkStatus.UNAVAILABLE, appLinkStatus(org.json.JSONObject("""{"errorCode":["ERROR_CODE_FETCH_ERROR"]}""")))
        assertEquals(AppLinkStatus.UNAVAILABLE, appLinkStatus(org.json.JSONObject("""{"linked":"true"}""")))
    }

    @Test @Config(sdk = [27])
    fun rejectsUnlistedCallerAndWrongChromeCertificate() {
        for (pkg in listOf("example.browser", "com.android.chrome")) {
            val caller = CallingAppInfo(pkg, listOf(Signature(byteArrayOf(1, 2, 3))), "https://example.org")
            val error = assertThrows(CredentialFailure::class.java) { RuntimeEnvironment.getApplication().browserOrigin(caller) }
            assertEquals(PasskeyFailure.ORIGIN_NOT_ALLOWED, error.reason)
        }
    }
}
