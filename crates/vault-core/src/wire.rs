use serde::{Deserialize, Serialize};

use crate::{Result, VaultError};

pub const FORMAT_VERSION: u32 = 1;
pub const MAX_RECORD_BYTES: usize = 32 * 1024;
pub(crate) const ID_BYTES: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultHeader {
    pub version: u32,
    pub vault_id: String,
    pub salt: String,
    pub nonce: String,
    pub ciphertext: String,
}

/// An alternate data-key wrapper stored only with the local profile.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PasskeyEnvelope {
    pub version: u32,
    pub nonce: String,
    pub ciphertext: String,
}

/// A portable, independently generated recovery-key wrapper. Version 2 adds the Argon2id salt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecoveryEnvelope {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub salt: Option<String>,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordEnvelope {
    pub version: u32,
    pub revision: u32,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupRecord {
    pub id: String,
    pub envelope: RecordEnvelope,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Backup {
    pub version: u32,
    pub header: VaultHeader,
    pub records: Vec<BackupRecord>,
    pub nonce: String,
    pub tag: String,
}

pub(crate) fn check_version(version: u32) -> Result<()> {
    if version != FORMAT_VERSION {
        return Err(VaultError::UnsupportedVersion(version));
    }
    Ok(())
}

pub(crate) fn decode_id(value: &str) -> Result<[u8; ID_BYTES]> {
    if value.len() != ID_BYTES * 2
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        return Err(VaultError::InvalidEncoding);
    }
    let mut id = [0; ID_BYTES];
    hex::decode_to_slice(value, &mut id).map_err(|_| VaultError::InvalidEncoding)?;
    Ok(id)
}
