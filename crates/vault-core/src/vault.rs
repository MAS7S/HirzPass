use zeroize::Zeroizing;

use crate::crypto::{
    KEY_BYTES, NONCE_BYTES, SALT_BYTES, SecretKey, TAG_BYTES, associated_data, decode_ciphertext,
    decode_fixed, derive_key, empty_key, encode, open, random_bytes, randomize, seal,
};
use crate::wire::{ID_BYTES, check_version, decode_id};
use crate::{
    FORMAT_VERSION, MAX_RECORD_BYTES, PasskeyEnvelope, RecordEnvelope, RecoveryEnvelope, Result,
    VaultError, VaultHeader,
};

pub const MAX_MASTER_PASSWORD_BYTES: usize = 1024;
pub const MIN_MASTER_PASSWORD_CHARS: usize = 15;
const HEADER_DOMAIN: &[u8] = b"password-vault/header";
const PASSKEY_DOMAIN: &[u8] = b"password-vault/webauthn-prf";
const RECOVERY_DOMAIN: &[u8] = b"password-vault/recovery";
const RECORD_DOMAIN: &[u8] = b"password-vault/record";
const ACTIVE: u8 = 1;
const DELETED: u8 = 0;

/// The caller owns any opened payload and should drop it as soon as it is consumed.
pub enum RecordPayload {
    Active(Zeroizing<Vec<u8>>),
    Deleted,
}

/// An unlocked vault holds one data key. The header can be persisted in encrypted storage.
pub struct Vault {
    pub(crate) id: [u8; ID_BYTES],
    header: VaultHeader,
    data_key: Option<SecretKey>,
}

impl Vault {
    /// The caller owns the password buffer and controls its lifetime.
    pub fn create(master_password: &[u8]) -> Result<Self> {
        let id = random_bytes::<ID_BYTES>()?;
        let mut data_key = empty_key();
        randomize(&mut data_key[..])?;
        let header = wrap_with_password(master_password, &id, &data_key)?;
        Ok(Self {
            id,
            header,
            data_key: Some(data_key),
        })
    }

    /// The authenticated key wrapper verifies the password before creating a session.
    pub fn unlock(master_password: &[u8], header: VaultHeader) -> Result<Self> {
        check_version(header.version)?;
        validate_password(master_password)?;
        let id = decode_id(&header.vault_id)?;
        let salt = decode_fixed::<SALT_BYTES>(&header.salt)?;
        let nonce = decode_fixed(&header.nonce)?;
        let wrapped_size = KEY_BYTES + TAG_BYTES;
        let ciphertext = decode_ciphertext(&header.ciphertext, wrapped_size..=wrapped_size)?;

        let wrapping_key = derive_key(master_password, &salt)?;
        let aad = associated_data(HEADER_DOMAIN, &id, &salt);
        let unwrapped = open(&wrapping_key, &aad, nonce, ciphertext)?;
        let mut data_key = empty_key();
        data_key.copy_from_slice(&unwrapped);
        Ok(Self {
            id,
            header,
            data_key: Some(data_key),
        })
    }

    /// Rewraps the data key with fresh salt and nonce while preserving encrypted records.
    pub fn rewrap_master_password(&self, password: &[u8]) -> Result<VaultHeader> {
        wrap_with_password(password, &self.id, self.key()?)
    }

    /// Issues a new recovery secret. The caller must keep it out of persistent application storage.
    pub fn issue_recovery_key(&self) -> Result<(Zeroizing<String>, RecoveryEnvelope)> {
        let mut secret = empty_key();
        randomize(&mut secret[..])?;
        let mut data_key = empty_key();
        data_key.copy_from_slice(self.key()?);
        let aad = associated_data(RECOVERY_DOMAIN, &self.id, &[]);
        let (nonce, ciphertext) = seal(&secret, &aad, &mut data_key[..])?;
        let mut code = Zeroizing::new(String::new());
        for byte in secret.iter() {
            use std::fmt::Write as _;
            write!(&mut *code, "{byte:02x}").map_err(|_| VaultError::Cryptography)?;
        }
        Ok((
            code,
            RecoveryEnvelope {
                version: FORMAT_VERSION,
                nonce,
                ciphertext,
            },
        ))
    }

    /// Opens the vault data key using its device recovery envelope.
    pub fn unlock_with_recovery(
        code: &str,
        header: VaultHeader,
        envelope: &RecoveryEnvelope,
    ) -> Result<Self> {
        check_version(header.version)?;
        check_version(envelope.version)?;
        let id = decode_id(&header.vault_id)?;
        let mut secret = empty_key();
        hex::decode_to_slice(code.trim(), &mut secret[..])
            .map_err(|_| VaultError::AuthenticationFailed)?;
        let aad = associated_data(RECOVERY_DOMAIN, &id, &[]);
        let nonce = decode_fixed(&envelope.nonce)?;
        let size = KEY_BYTES + TAG_BYTES;
        let ciphertext = decode_ciphertext(&envelope.ciphertext, size..=size)?;
        let opened = open(&secret, &aad, nonce, ciphertext)?;
        let mut data_key = empty_key();
        data_key.copy_from_slice(&opened);
        Ok(Self {
            id,
            header,
            data_key: Some(data_key),
        })
    }

    /// Updates the in-memory header after authenticating this session.
    pub fn change_master_password(&mut self, new_password: &[u8]) -> Result<()> {
        self.header = self.rewrap_master_password(new_password)?;
        Ok(())
    }

    /// Wraps the vault data key with a 32-byte WebAuthn PRF result.
    pub fn wrap_for_passkey(&self, prf: &[u8]) -> Result<PasskeyEnvelope> {
        let wrapping_key = passkey_key(prf)?;
        let aad = passkey_aad(&self.header, &self.id)?;
        let mut data_key = empty_key();
        data_key.copy_from_slice(self.key()?);
        let (nonce, ciphertext) = seal(&wrapping_key, &aad, &mut data_key[..])?;
        Ok(PasskeyEnvelope {
            version: FORMAT_VERSION,
            nonce,
            ciphertext,
        })
    }

    /// Authenticates the alternate key wrapper against the original vault header.
    pub fn unlock_with_passkey(
        prf: &[u8],
        header: VaultHeader,
        envelope: PasskeyEnvelope,
    ) -> Result<Self> {
        check_version(envelope.version)?;
        let id = decode_id(&header.vault_id)?;
        let aad = passkey_aad(&header, &id)?;
        let wrapping_key = passkey_key(prf)?;
        let nonce = decode_fixed(&envelope.nonce)?;
        let size = KEY_BYTES + TAG_BYTES;
        let ciphertext = decode_ciphertext(&envelope.ciphertext, size..=size)?;
        let unwrapped = open(&wrapping_key, &aad, nonce, ciphertext)?;
        let mut data_key = empty_key();
        data_key.copy_from_slice(&unwrapped);
        Ok(Self {
            id,
            header,
            data_key: Some(data_key),
        })
    }

    pub fn header(&self) -> &VaultHeader {
        &self.header
    }

    pub fn is_unlocked(&self) -> bool {
        self.data_key.is_some()
    }

    pub fn lock(&mut self) {
        self.data_key = None;
    }

    pub fn new_record_id() -> Result<String> {
        Ok(hex::encode(random_bytes::<ID_BYTES>()?))
    }

    pub fn seal_record(&self, id: &str, revision: u32, payload: &[u8]) -> Result<RecordEnvelope> {
        if !(1..=MAX_RECORD_BYTES).contains(&payload.len()) {
            return Err(VaultError::InvalidInput(
                "record payload length is out of range",
            ));
        }
        let mut body = Zeroizing::new(vec![ACTIVE; payload.len() + 1]);
        body[..payload.len()].copy_from_slice(payload);
        self.seal_payload(id, revision, &mut body)
    }

    pub fn seal_deletion(&self, id: &str, revision: u32) -> Result<RecordEnvelope> {
        self.seal_payload(id, revision, &mut [DELETED])
    }

    pub fn open_record(&self, id: &str, envelope: &RecordEnvelope) -> Result<RecordPayload> {
        let key = self.key()?;
        check_version(envelope.version)?;
        let aad = self.record_aad(id, envelope.revision)?;
        let nonce = decode_fixed(&envelope.nonce)?;
        let ciphertext = decode_ciphertext(
            &envelope.ciphertext,
            (1 + TAG_BYTES)..=(MAX_RECORD_BYTES + 1 + TAG_BYTES),
        )?;

        let mut body = open(key, &aad, nonce, ciphertext)?;
        match body.pop() {
            Some(ACTIVE) if !body.is_empty() => Ok(RecordPayload::Active(body)),
            Some(DELETED) if body.is_empty() => Ok(RecordPayload::Deleted),
            _ => Err(VaultError::InvalidInput("invalid encrypted record payload")),
        }
    }

    pub(crate) fn key(&self) -> Result<&[u8; KEY_BYTES]> {
        self.data_key
            .as_deref()
            .map(|key| &**key)
            .ok_or(VaultError::Locked)
    }

    fn seal_payload(&self, id: &str, revision: u32, body: &mut [u8]) -> Result<RecordEnvelope> {
        let key = self.key()?;
        let aad = self.record_aad(id, revision)?;
        let (nonce, ciphertext) = seal(key, &aad, body)?;
        Ok(RecordEnvelope {
            version: FORMAT_VERSION,
            revision,
            nonce,
            ciphertext,
        })
    }

    fn record_aad(&self, id: &str, revision: u32) -> Result<Vec<u8>> {
        if revision == 0 {
            return Err(VaultError::InvalidInput("record revision must be positive"));
        }
        let mut context = [0; ID_BYTES + 4];
        context[..ID_BYTES].copy_from_slice(&decode_id(id)?);
        context[ID_BYTES..].copy_from_slice(&revision.to_be_bytes());
        Ok(associated_data(RECORD_DOMAIN, &self.id, &context))
    }
}

fn passkey_key(prf: &[u8]) -> Result<SecretKey> {
    if prf.len() != KEY_BYTES {
        return Err(VaultError::InvalidInput("invalid passkey secret length"));
    }
    let mut key = empty_key();
    key.copy_from_slice(prf);
    Ok(key)
}

fn passkey_aad(header: &VaultHeader, id: &[u8; ID_BYTES]) -> Result<Vec<u8>> {
    check_version(header.version)?;
    let mut context = Vec::with_capacity(SALT_BYTES + NONCE_BYTES + KEY_BYTES + TAG_BYTES);
    context.extend_from_slice(&decode_fixed::<SALT_BYTES>(&header.salt)?);
    context.extend_from_slice(&decode_fixed::<NONCE_BYTES>(&header.nonce)?);
    context.extend_from_slice(&decode_fixed::<{ KEY_BYTES + TAG_BYTES }>(
        &header.ciphertext,
    )?);
    Ok(associated_data(PASSKEY_DOMAIN, id, &context))
}

fn wrap_with_password(
    password: &[u8],
    id: &[u8; ID_BYTES],
    data_key: &[u8; KEY_BYTES],
) -> Result<VaultHeader> {
    if validate_password(password)?.chars().count() < MIN_MASTER_PASSWORD_CHARS {
        return Err(VaultError::InvalidInput(
            "master password must have at least 15 characters",
        ));
    }
    let salt = random_bytes::<SALT_BYTES>()?;
    let wrapping_key = derive_key(password, &salt)?;
    let aad = associated_data(HEADER_DOMAIN, id, &salt);
    let mut wrapped_key = empty_key();
    wrapped_key.copy_from_slice(data_key);
    let (nonce, ciphertext) = seal(&wrapping_key, &aad, &mut wrapped_key[..])?;
    Ok(VaultHeader {
        version: FORMAT_VERSION,
        vault_id: hex::encode(id),
        salt: encode(&salt),
        nonce,
        ciphertext,
    })
}

fn validate_password(password: &[u8]) -> Result<&str> {
    if !(1..=MAX_MASTER_PASSWORD_BYTES).contains(&password.len()) {
        return Err(VaultError::InvalidInput(
            "master password byte length is out of range",
        ));
    }
    std::str::from_utf8(password)
        .map_err(|_| VaultError::InvalidInput("master password must be UTF-8"))
}
