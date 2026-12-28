package app.hirz.vault

import androidx.biometric.BiometricPrompt
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class VaultUnlockCallbackTest {
    private val events = mutableListOf<String>()
    private val callback = VaultUnlockCallback({ events += "unlocked" }, { events += it ?: "failed" })

    private fun succeed() {
        val constructor = BiometricPrompt.AuthenticationResult::class.java.declaredConstructors
            .single { it.parameterCount == 2 }.apply { isAccessible = true }
        callback.onAuthenticationSucceeded(
            constructor.newInstance(null, BiometricPrompt.AUTHENTICATION_RESULT_TYPE_BIOMETRIC) as BiometricPrompt.AuthenticationResult)
    }

    @Test fun failedReadsLeaveThePromptOpenForTheNextTry() {
        repeat(4) { callback.onAuthenticationFailed() }
        assertEquals(emptyList<String>(), events)
        succeed()
        assertEquals(listOf("unlocked"), events)
    }

    @Test fun onlyTheOtherWayAsksForThePassword() {
        val asking = VaultUnlockCallback({ events += "unlocked" }, { events += it ?: "failed" }, otherWay = true)
        asking.onAuthenticationError(BiometricPrompt.ERROR_NEGATIVE_BUTTON, "")
        asking.onAuthenticationError(BiometricPrompt.ERROR_USER_CANCELED, "")
        assertEquals(listOf("password", "closed"), events)
    }

    @Test fun eachEndOfThePromptHasItsReason() {
        val reasons = mapOf(
            BiometricPrompt.ERROR_TIMEOUT to "closed",
            BiometricPrompt.ERROR_CANCELED to "closed",
            BiometricPrompt.ERROR_USER_CANCELED to "closed",
            BiometricPrompt.ERROR_NEGATIVE_BUTTON to "closed",
            BiometricPrompt.ERROR_LOCKOUT to "lockout",
            BiometricPrompt.ERROR_LOCKOUT_PERMANENT to "lockout",
            BiometricPrompt.ERROR_NO_BIOMETRICS to "failed",
            BiometricPrompt.ERROR_HW_UNAVAILABLE to "failed"
        )
        for ((code, reason) in reasons) {
            events.clear()
            callback.onAuthenticationError(code, "")
            assertEquals(listOf(reason), events)
        }
    }
}
