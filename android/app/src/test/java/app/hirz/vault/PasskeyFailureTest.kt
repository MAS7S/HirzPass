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
            assertTrue(activity.isFinishing)
            val shadow = shadowOf(activity)
            assertEquals(Activity.RESULT_OK, shadow.resultCode)
            val error = PendingIntentHandler.retrieveCreateCredentialException(shadow.resultIntent)
            when (reason) {
                PasskeyFailure.BIOMETRIC_CANCELLED -> assertTrue(error is CreateCredentialCancellationException)
                PasskeyFailure.SAVE_FAILED, PasskeyFailure.UNKNOWN -> assertTrue(error is CreateCredentialUnknownException)
                else -> assertEquals(expected.getValue(reason), (error as CreatePublicKeyCredentialDomException).domError.javaClass)
            }
        }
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
