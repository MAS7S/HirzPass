package app.hirz.vault

import androidx.credentials.exceptions.*
import androidx.credentials.exceptions.domerrors.*
import androidx.credentials.exceptions.publickeycredential.*

internal enum class PasskeyFailureDetail {
    CALLER_NOT_PRIVILEGED, WEB_ORIGIN_MISMATCH, APP_SIGNER_MISMATCH, APP_LINK_MISSING, APP_LINK_UNAVAILABLE,
    APP_LINK_REDIRECT,
}

internal class CredentialFailure(
    val reason: PasskeyFailure,
    val detail: PasskeyFailureDetail?,
    val diagnostics: DalDiagnostics? = null,
) : Exception()

/** What the owner reads when no passkey was created. The code below it stays in English, for looking into the problem. */
internal fun PasskeyFailure.message(detail: PasskeyFailureDetail?): Int = when (this) {
    PasskeyFailure.CREDENTIAL_EXISTS -> R.string.passkey_exists
    PasskeyFailure.ALG_UNSUPPORTED -> R.string.passkey_unsupported
    PasskeyFailure.RPID_INVALID, PasskeyFailure.INVALID_REQUEST -> R.string.passkey_bad_request
    PasskeyFailure.ORIGIN_NOT_ALLOWED -> when (detail) {
        PasskeyFailureDetail.WEB_ORIGIN_MISMATCH -> R.string.passkey_other_website
        PasskeyFailureDetail.CALLER_NOT_PRIVILEGED -> R.string.passkey_unknown_browser
        else -> R.string.passkey_other_app
    }
    PasskeyFailure.UNLOCK_FAILED -> R.string.passkey_not_confirmed
    PasskeyFailure.SAVE_FAILED -> R.string.passkey_not_saved
    PasskeyFailure.UNKNOWN, PasskeyFailure.BIOMETRIC_CANCELLED ->
        if (detail == PasskeyFailureDetail.APP_LINK_UNAVAILABLE) R.string.passkey_other_app else R.string.passkey_failed
}

internal enum class PasskeyFailure {
    BIOMETRIC_CANCELLED, UNLOCK_FAILED, ORIGIN_NOT_ALLOWED, RPID_INVALID,
    ALG_UNSUPPORTED, INVALID_REQUEST, CREDENTIAL_EXISTS, SAVE_FAILED, UNKNOWN;

    fun error(detail: PasskeyFailureDetail? = null) = CredentialFailure(this, detail)

    private fun domError(): DomError? = when (this) {
        UNLOCK_FAILED -> NotAllowedError()
        ORIGIN_NOT_ALLOWED, RPID_INVALID -> SecurityError()
        ALG_UNSUPPORTED -> NotSupportedError()
        INVALID_REQUEST -> DataError()
        CREDENTIAL_EXISTS -> InvalidStateError()
        else -> null
    }

    fun createException(): CreateCredentialException {
        if (this == BIOMETRIC_CANCELLED) return CreateCredentialCancellationException()
        return domError()?.let { CreatePublicKeyCredentialDomException(it) } ?: CreateCredentialUnknownException()
    }

    fun getException(): GetCredentialException {
        if (this == BIOMETRIC_CANCELLED) return GetCredentialCancellationException()
        return domError()?.let { GetPublicKeyCredentialDomException(it) } ?: GetCredentialUnknownException()
    }
}
