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
