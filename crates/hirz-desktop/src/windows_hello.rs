use std::{io, ptr, slice};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use windows_sys::{
    Win32::{Networking::WindowsWebServices::*, UI::Input::KeyboardAndMouse::GetActiveWindow},
    core::w,
};
use zeroize::Zeroizing;

const RP: windows_sys::core::PCWSTR = w!("windows.hirz-bd58e.web.app");
const PRF_BYTES: usize = 32;

pub fn available() -> bool {
    let mut platform = 0;
    // These calls accept a valid stack-owned output pointer.
    unsafe {
        WebAuthNGetApiVersionNumber() >= WEBAUTHN_API_VERSION_6
            && WebAuthNIsUserVerifyingPlatformAuthenticatorAvailable(&mut platform) >= 0
            && platform != 0
    }
}

pub fn enrollment() -> io::Result<(Vec<u8>, [u8; PRF_BYTES])> {
    if !available() {
        return Err(unsupported());
    }
    let mut user_id = random()?;
    let rp = WEBAUTHN_RP_ENTITY_INFORMATION {
        dwVersion: WEBAUTHN_RP_ENTITY_INFORMATION_CURRENT_VERSION,
        pwszId: RP,
        pwszName: w!("HirzPass for Windows"),
        ..Default::default()
    };
    let user = WEBAUTHN_USER_ENTITY_INFORMATION {
        dwVersion: WEBAUTHN_USER_ENTITY_INFORMATION_CURRENT_VERSION,
        cbId: user_id.len() as u32,
        pbId: user_id.as_mut_ptr(),
        pwszName: w!("HirzPass vault"),
        pwszDisplayName: w!("HirzPass vault unlock"),
        ..Default::default()
    };
    let mut algorithm = WEBAUTHN_COSE_CREDENTIAL_PARAMETER {
        dwVersion: WEBAUTHN_COSE_CREDENTIAL_PARAMETER_CURRENT_VERSION,
        pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
        lAlg: WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256,
    };
    let parameters = WEBAUTHN_COSE_CREDENTIAL_PARAMETERS {
        cCredentialParameters: 1,
        pCredentialParameters: &mut algorithm,
    };
    let options = WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS {
        dwVersion: WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_6,
        dwTimeoutMilliseconds: 60_000,
        dwAuthenticatorAttachment: WEBAUTHN_AUTHENTICATOR_ATTACHMENT_PLATFORM,
        bRequireResidentKey: 1,
        dwUserVerificationRequirement: WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED,
        dwAttestationConveyancePreference: WEBAUTHN_ATTESTATION_CONVEYANCE_PREFERENCE_NONE,
        bEnablePrf: 1,
        ..Default::default()
    };
    let mut json = client_json("webauthn.create")?;
    let client = client_data(&mut json);
    let mut output = ptr::null_mut();
    // WebAuthn borrows the stack-owned inputs for this synchronous dialog.
    let result = unsafe {
        WebAuthNAuthenticatorMakeCredential(
            GetActiveWindow(),
            &rp,
            &user,
            &parameters,
            &client,
            &options,
            &mut output,
        )
    };
    if result < 0 {
        return Err(platform_error(result));
    }
    if output.is_null() {
        return Err(unsupported());
    }
    // A successful result is owned by WebAuthn and released by its matching free call.
    let credential = unsafe {
        let data = &*output;
        let id = if data.dwVersion >= WEBAUTHN_CREDENTIAL_ATTESTATION_VERSION_6
            && data.bPrfEnabled != 0
            && !data.pbCredentialId.is_null()
            && (1..=4096).contains(&data.cbCredentialId)
        {
            Some(slice::from_raw_parts(data.pbCredentialId, data.cbCredentialId as usize).to_vec())
        } else {
            None
        };
        WebAuthNFreeCredentialAttestation(output);
        id
    }
    .ok_or_else(unsupported)?;
    Ok((credential, random()?))
}

pub fn assertion(
    credential_id: &[u8],
    mut salt: [u8; PRF_BYTES],
) -> io::Result<Zeroizing<[u8; PRF_BYTES]>> {
    if !available() || credential_id.is_empty() || credential_id.len() > 4096 {
        return Err(unsupported());
    }
    let mut id = credential_id.to_vec();
    let mut credential = WEBAUTHN_CREDENTIAL {
        dwVersion: WEBAUTHN_CREDENTIAL_CURRENT_VERSION,
        cbId: id.len() as u32,
        pbId: id.as_mut_ptr(),
        pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
    };
    let mut first = WEBAUTHN_HMAC_SECRET_SALT {
        cbFirst: PRF_BYTES as u32,
        pbFirst: salt.as_mut_ptr(),
        ..Default::default()
    };
    let mut values = WEBAUTHN_HMAC_SECRET_SALT_VALUES {
        pGlobalHmacSalt: &mut first,
        ..Default::default()
    };
    let options = WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS {
        dwVersion: WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_6,
        dwTimeoutMilliseconds: 60_000,
        CredentialList: WEBAUTHN_CREDENTIALS {
            cCredentials: 1,
            pCredentials: &mut credential,
        },
        dwAuthenticatorAttachment: WEBAUTHN_AUTHENTICATOR_ATTACHMENT_PLATFORM,
        dwUserVerificationRequirement: WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED,
        dwFlags: WEBAUTHN_AUTHENTICATOR_HMAC_SECRET_VALUES_FLAG,
        pHmacSecretSaltValues: &mut values,
        ..Default::default()
    };
    let mut json = client_json("webauthn.get")?;
    let client = client_data(&mut json);
    let mut output = ptr::null_mut();
    // The pointers above refer to live buffers for the entire synchronous call.
    let result = unsafe {
        WebAuthNAuthenticatorGetAssertion(GetActiveWindow(), RP, &client, &options, &mut output)
    };
    if result < 0 {
        return Err(platform_error(result));
    }
    if output.is_null() {
        return Err(unsupported());
    }
    // Read only the documented returned lengths, require the expected credential and UV flag.
    let secret = unsafe {
        let data = &*output;
        let verified = data.cbAuthenticatorData >= 37
            && !data.pbAuthenticatorData.is_null()
            && (*data.pbAuthenticatorData.add(32) & 0x04) != 0;
        let expected = data.Credential.cbId as usize == id.len()
            && !data.Credential.pbId.is_null()
            && slice::from_raw_parts(data.Credential.pbId, id.len()) == id;
        let output_value = if verified && expected && data.dwVersion >= WEBAUTHN_ASSERTION_VERSION_3
        {
            data.pHmacSecret.as_ref().and_then(|result| {
                if result.cbFirst as usize != PRF_BYTES || result.pbFirst.is_null() {
                    return None;
                }
                let mut secret = Zeroizing::new([0; PRF_BYTES]);
                secret.copy_from_slice(slice::from_raw_parts(result.pbFirst, PRF_BYTES));
                Some(secret)
            })
        } else {
            None
        };
        WebAuthNFreeAssertion(output);
        output_value
    };
    secret.ok_or_else(unsupported)
}

fn random() -> io::Result<[u8; PRF_BYTES]> {
    let mut bytes = [0; PRF_BYTES];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("secure randomness unavailable"))?;
    Ok(bytes)
}

fn client_json(kind: &str) -> io::Result<Vec<u8>> {
    let challenge = URL_SAFE_NO_PAD.encode(random()?);
    Ok(serde_json::to_vec(&serde_json::json!({
        "type": kind, "challenge": challenge, "origin": "https://windows.hirz-bd58e.web.app",
        "crossOrigin": false,
    }))?)
}

fn client_data(bytes: &mut [u8]) -> WEBAUTHN_CLIENT_DATA {
    WEBAUTHN_CLIENT_DATA {
        dwVersion: WEBAUTHN_CLIENT_DATA_CURRENT_VERSION,
        cbClientDataJSON: bytes.len() as u32,
        pbClientDataJSON: bytes.as_mut_ptr(),
        pwszHashAlgId: WEBAUTHN_HASH_ALGORITHM_SHA_256,
    }
}

fn unsupported() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "Windows Hello PRF is unavailable. Use your master password.",
    )
}

fn platform_error(code: i32) -> io::Error {
    io::Error::other(format!(
        "Windows Hello did not complete (0x{:08x}). Use your master password.",
        code as u32
    ))
}
