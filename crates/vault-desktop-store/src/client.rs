use super::{MAX_SNAPSHOT_BYTES, StoreError, lock_directory, platform, read_snapshot, write_file};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{io, path::PathBuf};
use zeroize::Zeroizing;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientData {
    vaults: Vec<Value>,
    records: Vec<Value>,
    outbox: Vec<Value>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientSnapshot {
    pub revision: u32,
    pub legacy_migrated: bool,
    pub data: ClientData,
}

pub struct ClientStore(pub PathBuf);

impl ClientStore {
    pub fn read(&self) -> Result<ClientSnapshot, StoreError> {
        let _lock = lock_directory(&self.0)?;
        self.read_current()
    }

    pub fn write(&self, revision: u32, data: ClientData) -> Result<bool, StoreError> {
        let _lock = lock_directory(&self.0)?;
        let current = self.read_current()?;
        if current.revision != revision {
            return Ok(false);
        }
        let legacy = |rows: &[Value]| {
            rows.iter()
                .filter(|profile| profile.get("legacyWindows") == Some(&Value::Bool(true)))
                .count()
        };
        let imported = legacy(&data.vaults);
        if imported > 1 || current.legacy_migrated && imported > legacy(&current.data.vaults) {
            return Err(StoreError::AlreadyExists);
        }
        let snapshot = ClientSnapshot {
            revision: revision
                .checked_add(1)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?,
            legacy_migrated: current.legacy_migrated || imported != 0,
            data,
        };
        let bytes = serde_json::to_vec(&snapshot)?;
        if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
            return Err(StoreError::SnapshotTooLarge);
        }
        let encrypted = platform::protect(bytes)?;
        write_file(&self.0.join("profiles.dat"), &encrypted)?;
        Ok(true)
    }

    pub fn protect_hello_key(
        &self,
        profile_id: &str,
        credential_id: &str,
        key: &[u8; 32],
    ) -> Result<Vec<u8>, StoreError> {
        let snapshot = self.read()?;
        if !snapshot
            .data
            .vaults
            .iter()
            .any(|item| item["id"] == profile_id)
        {
            return Err(StoreError::DeviceUnlockUnavailable);
        }
        let mut bound = hello_context(profile_id, credential_id)?;
        bound.extend_from_slice(key);
        Ok(platform::protect(bound)?)
    }

    pub fn open_hello_key(
        &self,
        profile_id: &str,
        credential_id: &str,
    ) -> Result<Zeroizing<[u8; 32]>, StoreError> {
        let context = hello_context(profile_id, credential_id)?;
        let snapshot = self.read()?;
        let passkey = snapshot
            .data
            .vaults
            .iter()
            .find(|item| item["id"] == profile_id && item["rotation"].is_null())
            .and_then(|item| item.get("passkey"))
            .filter(|item| {
                item["method"] == "windows-consent" && item["credentialId"] == credential_id
            })
            .ok_or(StoreError::DeviceUnlockUnavailable)?;
        let bytes: Vec<u8> = serde_json::from_value(passkey["protected"].clone())?;
        let bound = Zeroizing::new(platform::unprotect_required(bytes)?);
        let key = bound
            .strip_prefix(context.as_slice())
            .filter(|value| value.len() == 32)
            .ok_or(StoreError::DeviceUnlockUnavailable)?;
        let mut result = Zeroizing::new([0; 32]);
        result.copy_from_slice(key);
        Ok(result)
    }

    fn read_current(&self) -> Result<ClientSnapshot, StoreError> {
        match read_snapshot(&self.0.join("profiles.dat")) {
            Ok(bytes) => Ok(serde_json::from_slice(&platform::unprotect_required(
                bytes,
            )?)?),
            Err(StoreError::Io(error)) if error.kind() == io::ErrorKind::NotFound => {
                Ok(ClientSnapshot::default())
            }
            Err(error) => Err(error),
        }
    }
}

fn hello_context(profile_id: &str, credential_id: &str) -> Result<Vec<u8>, StoreError> {
    if profile_id.len() != 36
        || credential_id.len() != 43
        || ![profile_id, credential_id].into_iter().all(|id| {
            id.bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        })
    {
        return Err(StoreError::DeviceUnlockUnavailable);
    }
    Ok(format!("hirz/windows-consent/v1:{profile_id}:{credential_id}:").into_bytes())
}
