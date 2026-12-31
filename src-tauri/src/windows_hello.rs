use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{ffi::c_void, mem, ptr};
use vault_desktop_store::client::{
    HELLO_DPAPI_MAGIC, HELLO_V2_MAGIC, hello_v2_context, validate_hello_ids,
};
use crate::store::SharedStore;
use windows_sys::{
    Win32::{
        Foundation::ERROR_CANCELLED,
        Security::Cryptography::{
            BCRYPT_OAEP_PADDING_INFO, NCRYPT_ALLOW_DECRYPT_FLAG, NCRYPT_KEY_HANDLE,
            NCRYPT_OVERWRITE_KEY_FLAG, NCRYPT_PAD_OAEP_FLAG, NCRYPT_PAD_PKCS1_FLAG,
            NCRYPT_PROV_HANDLE, NCRYPT_UI_FORCE_HIGH_PROTECTION_FLAG, NCRYPT_UI_POLICY,
            NCryptCreatePersistedKey, NCryptDecrypt, NCryptDeleteKey, NCryptEncrypt,
            NCryptFinalizeKey, NCryptFreeObject, NCryptOpenKey, NCryptOpenStorageProvider,
            NCryptSetProperty,
        },
    },
    core::w,
};
use zeroize::Zeroizing;

const PROVIDER_NGC: &str = "ngc";
const PROVIDER_PCP: &str = "pcp";
const PADDING_OAEP_SHA256: &str = "oaep-sha256";
const PADDING_PKCS1: &str = "pkcs1";

const STATUS_NTE_USER_CANCELLED: u32 = 0x8009_0036;
const STATUS_HRESULT_CANCELLED: u32 = 0x8007_04C7;

const NGC_PROVIDER_NAME: *const u16 = w!("Microsoft Passport Key Storage Provider");
const PCP_PROVIDER_NAME: *const u16 = w!("Microsoft Platform Crypto Provider");
const ALG_RSA: *const u16 = w!("RSA");
const ALG_SHA256: *const u16 = w!("SHA256");
const PROP_LENGTH: *const u16 = w!("Length");
const PROP_KEY_USAGE: *const u16 = w!("Key Usage");
const PROP_EXPORT_POLICY: *const u16 = w!("Export Policy");
const PROP_UI_POLICY: *const u16 = w!("UI Policy");
const PROP_HWND: *const u16 = w!("HWND Handle");
const PROP_NGC_CACHE_TYPE: *const u16 = w!("NgcCacheType");

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloEnrollment {
    pub credential_id: String,
    pub protected: Vec<u8>,
    pub secret: Zeroizing<[u8; 32]>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HelloEnvelopeV2 {
    pub version: u32,
    pub provider: String,
    pub profile_id: String,
    pub credential_id: String,
    pub key_name: String,
    pub padding: String,
    pub require_consent: bool,
    pub wrapped_secret: Vec<u8>,
}

enum HelloWrapError {
    Canceled,
    Unavailable,
}

struct ProvGuard(NCRYPT_PROV_HANDLE);

impl Drop for ProvGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                let _ = NCryptFreeObject(self.0);
            }
        }
    }
}

struct KeyGuard(NCRYPT_KEY_HANDLE);

impl KeyGuard {
    fn delete(mut self) {
        if self.0 != 0 {
            let status = unsafe { NCryptDeleteKey(self.0, 0) };
            if status == 0 {
                // NCryptDeleteKey frees the key handle on success.
                self.0 = 0;
            }
        }
    }
}

impl Drop for KeyGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                let _ = NCryptFreeObject(self.0);
            }
        }
    }
}

fn is_user_cancelled(status: i32) -> bool {
    let code = status as u32;
    code == STATUS_NTE_USER_CANCELLED || code == STATUS_HRESULT_CANCELLED || code == ERROR_CANCELLED
}

fn to_wide_z(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn derive_key_name(profile_id: &str, credential_id: &str) -> String {
    let digest = Sha256::digest(format!("hirz/windows-hello/v2:{profile_id}:{credential_id}").as_bytes());
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("hirz-vault-{hex}")
}

fn open_provider(provider_name: *const u16) -> Result<ProvGuard, i32> {
    let mut handle: NCRYPT_PROV_HANDLE = 0;
    let status = unsafe { NCryptOpenStorageProvider(&mut handle, provider_name, 0) };
    if status != 0 || handle == 0 {
        return Err(status);
    }
    Ok(ProvGuard(handle))
}

fn set_u32_property(handle: NCRYPT_KEY_HANDLE, property: *const u16, value: u32) -> i32 {
    let bytes = value.to_ne_bytes();
    unsafe { NCryptSetProperty(handle, property, bytes.as_ptr(), bytes.len() as u32, 0) }
}

fn set_hwnd_property(handle: NCRYPT_KEY_HANDLE, hwnd: isize) -> i32 {
    if hwnd == 0 {
        return 0;
    }
    let raw = (hwnd as usize).to_ne_bytes();
    unsafe { NCryptSetProperty(handle, PROP_HWND, raw.as_ptr(), raw.len() as u32, 0) }
}

fn set_ngc_ui_policy(handle: NCRYPT_KEY_HANDLE, arabic: bool) -> i32 {
    let title = to_wide_z("HirzPass");
    let friendly = to_wide_z("HirzPass Vault Key");
    let description = to_wide_z(if arabic {
        "تحقّق من هويتك لفتح خزنة HirzPass"
    } else {
        "Verify your identity for your HirzPass vault"
    });
    let policy = NCRYPT_UI_POLICY {
        dwVersion: 1,
        dwFlags: NCRYPT_UI_FORCE_HIGH_PROTECTION_FLAG,
        pszCreationTitle: title.as_ptr(),
        pszFriendlyName: friendly.as_ptr(),
        pszDescription: description.as_ptr(),
    };
    unsafe {
        NCryptSetProperty(
            handle,
            PROP_UI_POLICY,
            (&policy as *const NCRYPT_UI_POLICY).cast::<u8>(),
            mem::size_of::<NCRYPT_UI_POLICY>() as u32,
            0,
        )
    }
}

fn ncrypt_encrypt_with_padding(
    key: NCRYPT_KEY_HANDLE,
    plaintext: &[u8],
) -> Result<(String, Vec<u8>), HelloWrapError> {
    let oaep = BCRYPT_OAEP_PADDING_INFO {
        pszAlgId: ALG_SHA256,
        pbLabel: ptr::null_mut(),
        cbLabel: 0,
    };
    match run_encrypt(
        key,
        plaintext,
        (&oaep as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>(),
        NCRYPT_PAD_OAEP_FLAG,
    ) {
        Ok(bytes) => return Ok((PADDING_OAEP_SHA256.to_owned(), bytes)),
        Err(status) if is_user_cancelled(status) => return Err(HelloWrapError::Canceled),
        Err(_) => {}
    }
    match run_encrypt(key, plaintext, ptr::null(), NCRYPT_PAD_PKCS1_FLAG) {
        Ok(bytes) => Ok((PADDING_PKCS1.to_owned(), bytes)),
        Err(status) if is_user_cancelled(status) => Err(HelloWrapError::Canceled),
        Err(_) => Err(HelloWrapError::Unavailable),
    }
}

fn run_encrypt(
    key: NCRYPT_KEY_HANDLE,
    plaintext: &[u8],
    padding_info: *const c_void,
    flags: u32,
) -> Result<Vec<u8>, i32> {
    let input_len = u32::try_from(plaintext.len()).map_err(|_| -1)?;
    let mut needed = 0u32;
    let status = unsafe {
        NCryptEncrypt(
            key,
            plaintext.as_ptr(),
            input_len,
            padding_info,
            ptr::null_mut(),
            0,
            &mut needed,
            flags,
        )
    };
    if status != 0 || needed == 0 {
        return Err(status);
    }
    let mut out = vec![0u8; needed as usize];
    let mut written = 0u32;
    let status = unsafe {
        NCryptEncrypt(
            key,
            plaintext.as_ptr(),
            input_len,
            padding_info,
            out.as_mut_ptr(),
            needed,
            &mut written,
            flags,
        )
    };
    if status != 0 {
        return Err(status);
    }
    out.truncate(written as usize);
    Ok(out)
}

fn run_decrypt(
    key: NCRYPT_KEY_HANDLE,
    ciphertext: &[u8],
    padding: &str,
) -> Result<Zeroizing<Vec<u8>>, i32> {
    let input_len = u32::try_from(ciphertext.len()).map_err(|_| -1)?;
    let oaep = BCRYPT_OAEP_PADDING_INFO {
        pszAlgId: ALG_SHA256,
        pbLabel: ptr::null_mut(),
        cbLabel: 0,
    };
    let (padding_info, flags) = match padding {
        PADDING_OAEP_SHA256 => (
            (&oaep as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>(),
            NCRYPT_PAD_OAEP_FLAG,
        ),
        PADDING_PKCS1 => (ptr::null(), NCRYPT_PAD_PKCS1_FLAG),
        _ => return Err(-1),
    };
    let mut needed = 0u32;
    let status = unsafe {
        NCryptDecrypt(
            key,
            ciphertext.as_ptr(),
            input_len,
            padding_info,
            ptr::null_mut(),
            0,
            &mut needed,
            flags,
        )
    };
    if status != 0 || needed == 0 {
        return Err(status);
    }
    let mut out = Zeroizing::new(vec![0u8; needed as usize]);
    let mut written = 0u32;
    let status = unsafe {
        NCryptDecrypt(
            key,
            ciphertext.as_ptr(),
            input_len,
            padding_info,
            out.as_mut_ptr(),
            needed,
            &mut written,
            flags,
        )
    };
    if status != 0 {
        return Err(status);
    }
    out.truncate(written as usize);
    Ok(out)
}

fn create_and_wrap_with_provider(
    provider_label: &str,
    provider_name: *const u16,
    hwnd: isize,
    arabic: bool,
    profile_id: &str,
    credential_id: &str,
    key_name: &str,
    bound_plaintext: &[u8],
) -> Result<HelloEnvelopeV2, HelloWrapError> {
    let prov = open_provider(provider_name).map_err(|status| {
        if is_user_cancelled(status) {
            HelloWrapError::Canceled
        } else {
            HelloWrapError::Unavailable
        }
    })?;

    let wide_name = to_wide_z(key_name);
    let mut key_handle: NCRYPT_KEY_HANDLE = 0;
    let status = unsafe {
        NCryptCreatePersistedKey(
            prov.0,
            &mut key_handle,
            ALG_RSA,
            wide_name.as_ptr(),
            0,
            NCRYPT_OVERWRITE_KEY_FLAG,
        )
    };
    if status != 0 || key_handle == 0 {
        return Err(if is_user_cancelled(status) {
            HelloWrapError::Canceled
        } else {
            HelloWrapError::Unavailable
        });
    }
    let key = KeyGuard(key_handle);

    let _ = set_u32_property(key.0, PROP_LENGTH, 2048);
    if set_u32_property(key.0, PROP_KEY_USAGE, NCRYPT_ALLOW_DECRYPT_FLAG) != 0 {
        key.delete();
        return Err(HelloWrapError::Unavailable);
    }
    // Keys are non-exportable by default; clear export policy when supported by the KSP.
    let _ = set_u32_property(key.0, PROP_EXPORT_POLICY, 0);
    let _ = set_hwnd_property(key.0, hwnd);

    let require_consent = if provider_label == PROVIDER_NGC {
        let ui_ok = set_ngc_ui_policy(key.0, arabic) == 0;
        let cache_ok = set_u32_property(key.0, PROP_NGC_CACHE_TYPE, 1) == 0;
        !(ui_ok && cache_ok)
    } else {
        true
    };

    let finalize_status = unsafe { NCryptFinalizeKey(key.0, 0) };
    if finalize_status != 0 {
        key.delete();
        return Err(if is_user_cancelled(finalize_status) {
            HelloWrapError::Canceled
        } else {
            HelloWrapError::Unavailable
        });
    }

    let (padding, wrapped_secret) = match ncrypt_encrypt_with_padding(key.0, bound_plaintext) {
        Ok(result) => result,
        Err(err) => {
            key.delete();
            return Err(err);
        }
    };

    Ok(HelloEnvelopeV2 {
        version: 2,
        provider: provider_label.to_owned(),
        profile_id: profile_id.to_owned(),
        credential_id: credential_id.to_owned(),
        key_name: key_name.to_owned(),
        padding,
        require_consent,
        wrapped_secret,
    })
}

fn delete_ncrypt_key_in_provider(provider_name: *const u16, key_name: &str) {
    let Ok(prov) = open_provider(provider_name) else {
        return;
    };
    let wide_name = to_wide_z(key_name);
    let mut key_handle: NCRYPT_KEY_HANDLE = 0;
    let status = unsafe { NCryptOpenKey(prov.0, &mut key_handle, wide_name.as_ptr(), 0, 0) };
    if status == 0 && key_handle != 0 {
        KeyGuard(key_handle).delete();
    }
}

fn delete_ncrypt_key_everywhere(key_name: &str) {
    delete_ncrypt_key_in_provider(NGC_PROVIDER_NAME, key_name);
    delete_ncrypt_key_in_provider(PCP_PROVIDER_NAME, key_name);
}

fn extract_v2_secret(
    profile_id: &str,
    credential_id: &str,
    plaintext: &[u8],
) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    let context = hello_v2_context(profile_id, credential_id).map_err(|_| "passkey.failed")?;
    let secret_slice = plaintext
        .strip_prefix(context.as_slice())
        .filter(|value| value.len() == 32)
        .ok_or("passkey.failed")?;
    let mut secret = Zeroizing::new([0u8; 32]);
    secret.copy_from_slice(secret_slice);
    Ok(secret)
}

fn validate_envelope_v2(
    envelope: &HelloEnvelopeV2,
    profile_id: &str,
    credential_id: &str,
) -> Result<(), &'static str> {
    if envelope.version != 2
        || envelope.profile_id != profile_id
        || envelope.credential_id != credential_id
        || envelope.key_name != derive_key_name(profile_id, credential_id)
        || !matches!(envelope.provider.as_str(), PROVIDER_NGC | PROVIDER_PCP)
        || !matches!(
            envelope.padding.as_str(),
            PADDING_OAEP_SHA256 | PADDING_PKCS1
        )
        || envelope.wrapped_secret.is_empty()
    {
        return Err("passkey.failed");
    }
    Ok(())
}

fn select_hardware_envelope<F>(mut try_provider: F) -> Result<HelloEnvelopeV2, &'static str>
where
    F: FnMut(&str, *const u16) -> Result<HelloEnvelopeV2, HelloWrapError>,
{
    match try_provider(PROVIDER_NGC, NGC_PROVIDER_NAME) {
        Ok(env) => Ok(env),
        Err(HelloWrapError::Canceled) => Err("passkey.windowsCanceled"),
        Err(HelloWrapError::Unavailable) => match try_provider(PROVIDER_PCP, PCP_PROVIDER_NAME) {
            Ok(env) => Ok(env),
            Err(HelloWrapError::Canceled) => Err("passkey.windowsCanceled"),
            Err(HelloWrapError::Unavailable) => Err("passkey.windowsHardwareUnavailable"),
        },
    }
}

pub fn enroll(
    store: &SharedStore,
    hwnd: isize,
    profile_id: &str,
    arabic: bool,
) -> Result<HelloEnrollment, &'static str> {
    store
        .with(|file| file.verify_hello_profile(profile_id))
        .map_err(|_| "passkey.failed")?;
    crate::windows_consent::verify(hwnd, arabic)?;

    let mut secret = Zeroizing::new([0u8; 32]);
    getrandom::fill(secret.as_mut_slice()).map_err(|_| "passkey.failed")?;
    let mut id = [0u8; 32];
    getrandom::fill(&mut id).map_err(|_| "passkey.failed")?;
    let credential_id = URL_SAFE_NO_PAD.encode(id);

    let mut bound = Zeroizing::new(
        hello_v2_context(profile_id, &credential_id).map_err(|_| "passkey.failed")?,
    );
    bound.extend_from_slice(secret.as_slice());
    let key_name = derive_key_name(profile_id, &credential_id);

    let envelope = select_hardware_envelope(|provider_label, provider_name| {
        let result = create_and_wrap_with_provider(
            provider_label,
            provider_name,
            hwnd,
            arabic,
            profile_id,
            &credential_id,
            &key_name,
            bound.as_slice(),
        );
        if let Err(ref err) = result {
            match err {
                HelloWrapError::Canceled => delete_ncrypt_key_everywhere(&key_name),
                HelloWrapError::Unavailable => delete_ncrypt_key_in_provider(provider_name, &key_name),
            }
        }
        result
    })?;

    let json = Zeroizing::new(serde_json::to_vec(&envelope).map_err(|_| "passkey.failed")?);
    let protected = match store.with(|file| file.seal_hello_v2(profile_id, &credential_id, json.to_vec())) {
        Ok(sealed) => sealed,
        Err(_) => {
            delete_ncrypt_key_everywhere(&key_name);
            return Err("passkey.failed");
        }
    };

    Ok(HelloEnrollment {
        credential_id,
        protected,
        secret,
    })
}

pub fn open(
    store: &SharedStore,
    hwnd: isize,
    profile_id: &str,
    credential_id: &str,
    arabic: bool,
    has_read: impl FnOnce(),
) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    let protected = store
        .with(|file| file.read_hello_protected(profile_id, credential_id))
        .map_err(|_| "passkey.failed")?;
    has_read();

    if protected.starts_with(HELLO_DPAPI_MAGIC) {
        crate::windows_consent::verify(hwnd, arabic)?;
        return store
            .with(|file| file.open_hello_key(profile_id, credential_id))
            .map_err(|_| "passkey.failed");
    }

    if !protected.starts_with(HELLO_V2_MAGIC) {
        return Err("passkey.failed");
    }

    let json = store
        .with(|file| file.open_hello_v2_envelope(&protected))
        .map_err(|_| "passkey.failed")?;
    let envelope: HelloEnvelopeV2 =
        serde_json::from_slice(&json).map_err(|_| "passkey.failed")?;
    validate_envelope_v2(&envelope, profile_id, credential_id)?;

    if envelope.require_consent || envelope.provider == PROVIDER_PCP {
        crate::windows_consent::verify(hwnd, arabic)?;
    }

    let provider_name = match envelope.provider.as_str() {
        PROVIDER_NGC => NGC_PROVIDER_NAME,
        PROVIDER_PCP => PCP_PROVIDER_NAME,
        _ => return Err("passkey.failed"),
    };
    let prov = open_provider(provider_name).map_err(|_| "passkey.windowsUnavailable")?;
    let wide_name = to_wide_z(&envelope.key_name);
    let mut key_handle: NCRYPT_KEY_HANDLE = 0;
    let open_status = unsafe { NCryptOpenKey(prov.0, &mut key_handle, wide_name.as_ptr(), 0, 0) };
    if open_status != 0 || key_handle == 0 {
        return Err(if is_user_cancelled(open_status) {
            "passkey.windowsCanceled"
        } else {
            "passkey.windowsRenew"
        });
    }
    let key = KeyGuard(key_handle);
    let _ = set_hwnd_property(key.0, hwnd);

    let plaintext = run_decrypt(key.0, &envelope.wrapped_secret, &envelope.padding).map_err(
        |status| {
            if is_user_cancelled(status) {
                "passkey.windowsCanceled"
            } else {
                "passkey.failed"
            }
        },
    )?;

    extract_v2_secret(profile_id, credential_id, &plaintext)
}

pub fn remove(
    store: &SharedStore,
    profile_id: &str,
    credential_id: Option<&str>,
) -> Result<(), &'static str> {
    let mut key_names = Vec::new();
    if let Some(cid) = credential_id {
        if validate_hello_ids(profile_id, cid).is_ok() {
            if let Ok(protected) = store.with(|file| file.read_hello_protected(profile_id, cid))
                && protected.starts_with(HELLO_V2_MAGIC)
                && let Ok(json) = store.with(|file| file.open_hello_v2_envelope(&protected))
                && let Ok(env) = serde_json::from_slice::<HelloEnvelopeV2>(&json)
            {
                key_names.push(env.key_name);
            }
            let derived = derive_key_name(profile_id, cid);
            if !key_names.contains(&derived) {
                key_names.push(derived);
            }
        }
    }

    let stored_cid = store
        .change(|file| file.clear_hello_protected(profile_id, credential_id))
        .map_err(|_| "passkey.failed")?;
    if let Some(cid) = stored_cid
        && validate_hello_ids(profile_id, &cid).is_ok()
    {
        let derived = derive_key_name(profile_id, &cid);
        if !key_names.contains(&derived) {
            key_names.push(derived);
        }
    }

    for key_name in key_names {
        delete_ncrypt_key_everywhere(&key_name);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        HelloEnvelopeV2, HelloWrapError, PADDING_OAEP_SHA256, PROVIDER_NGC, PROVIDER_PCP,
        derive_key_name, extract_v2_secret, is_user_cancelled, select_hardware_envelope,
        validate_envelope_v2,
    };
    use vault_desktop_store::client::hello_v2_context;
    use windows_sys::Win32::Foundation::ERROR_CANCELLED;

    #[test]
    fn key_name_is_deterministic_and_bound_to_profile_and_credential() {
        let p1 = "00000000-0000-4000-8000-000000000001";
        let p2 = "00000000-0000-4000-8000-000000000002";
        let c1 = "A".repeat(43);
        let c2 = "B".repeat(43);

        let name = derive_key_name(p1, &c1);
        assert_eq!(name, derive_key_name(p1, &c1));
        assert!(name.starts_with("hirz-vault-"));
        assert_ne!(name, derive_key_name(p2, &c1));
        assert_ne!(name, derive_key_name(p1, &c2));
    }

    #[test]
    fn envelope_v2_validation_and_secret_extraction_enforce_bindings() {
        let profile = "00000000-0000-4000-8000-000000000001";
        let other_profile = "00000000-0000-4000-8000-000000000002";
        let cred = "C".repeat(43);
        let env = HelloEnvelopeV2 {
            version: 2,
            provider: PROVIDER_NGC.to_owned(),
            profile_id: profile.to_owned(),
            credential_id: cred.clone(),
            key_name: derive_key_name(profile, &cred),
            padding: PADDING_OAEP_SHA256.to_owned(),
            require_consent: false,
            wrapped_secret: vec![1, 2, 3],
        };
        let encoded = serde_json::to_vec(&env).unwrap();
        let decoded: HelloEnvelopeV2 = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(decoded, env);
        assert!(validate_envelope_v2(&decoded, profile, &cred).is_ok());
        assert!(validate_envelope_v2(&decoded, other_profile, &cred).is_err());

        let mut bad_provider = decoded.clone();
        bad_provider.provider = "software".to_owned();
        assert!(validate_envelope_v2(&bad_provider, profile, &cred).is_err());

        let mut pcp = decoded;
        pcp.provider = PROVIDER_PCP.to_owned();
        assert!(validate_envelope_v2(&pcp, profile, &cred).is_ok());

        let mut bound = hello_v2_context(profile, &cred).unwrap();
        let expected_secret = [9u8; 32];
        bound.extend_from_slice(&expected_secret);
        assert_eq!(*extract_v2_secret(profile, &cred, &bound).unwrap(), expected_secret);
        assert!(extract_v2_secret(other_profile, &cred, &bound).is_err());
    }

    #[test]
    fn user_cancellation_status_codes_never_trigger_fallback() {
        assert!(is_user_cancelled(0x8009_0036_u32 as i32));
        assert!(is_user_cancelled(0x8007_04C7_u32 as i32));
        assert!(is_user_cancelled(ERROR_CANCELLED as i32));
        assert!(!is_user_cancelled(0x8009_0016_u32 as i32));
    }

    #[test]
    fn hardware_provider_failure_rejects_software_dpapi_fallback() {
        let sample = |provider: &str| HelloEnvelopeV2 {
            version: 2,
            provider: provider.to_owned(),
            profile_id: "00000000-0000-4000-8000-000000000001".to_owned(),
            credential_id: "C".repeat(43),
            key_name: "hirz-vault-test".to_owned(),
            padding: PADDING_OAEP_SHA256.to_owned(),
            require_consent: false,
            wrapped_secret: vec![1, 2, 3],
        };

        let mut seen = Vec::new();
        let ngc_ok = select_hardware_envelope(|label, _| {
            seen.push(label.to_owned());
            Ok(sample(label))
        })
        .unwrap();
        assert_eq!(ngc_ok.provider, PROVIDER_NGC);
        assert_eq!(seen, vec![PROVIDER_NGC]);

        let mut seen = Vec::new();
        let pcp_ok = select_hardware_envelope(|label, _| {
            seen.push(label.to_owned());
            if label == PROVIDER_NGC {
                Err(HelloWrapError::Unavailable)
            } else {
                Ok(sample(label))
            }
        })
        .unwrap();
        assert_eq!(pcp_ok.provider, PROVIDER_PCP);
        assert_eq!(seen, vec![PROVIDER_NGC, PROVIDER_PCP]);

        let canceled = select_hardware_envelope(|label, _| {
            if label == PROVIDER_NGC {
                Err(HelloWrapError::Canceled)
            } else {
                unreachable!("PCP must not be attempted after NGC cancellation")
            }
        });
        assert_eq!(canceled.unwrap_err(), "passkey.windowsCanceled");

        let refused = select_hardware_envelope(|_, _| Err(HelloWrapError::Unavailable));
        assert_eq!(refused.unwrap_err(), "passkey.windowsHardwareUnavailable");
    }
}
