use super::{MAX_SNAPSHOT_BYTES, StoreError, lock_directory, platform, read_snapshot, write_file};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

pub const HELLO_DPAPI_MAGIC: &[u8] = b"HIRZ-DPAPI-1\0";
pub const HELLO_V2_MAGIC: &[u8] = b"HIRZ-HELLO-V2\0";
const BACKUP_PINS_FILE: &str = "backup-pins.dat";
const MAX_BACKUP_PINS: usize = 256;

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

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BackupPins {
    directories: Vec<String>,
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
        self.write_snapshot(&snapshot)?;
        Ok(true)
    }

    pub fn verify_hello_profile(&self, profile_id: &str) -> Result<(), StoreError> {
        validate_hello_id(profile_id, 36)?;
        let snapshot = self.read()?;
        if !snapshot
            .data
            .vaults
            .iter()
            .any(|item| item["id"] == profile_id && item["rotation"].is_null())
        {
            return Err(StoreError::DeviceUnlockUnavailable);
        }
        Ok(())
    }

    pub fn protect_hello_key(
        &self,
        profile_id: &str,
        credential_id: &str,
        key: &[u8; 32],
    ) -> Result<Vec<u8>, StoreError> {
        self.verify_hello_profile(profile_id)?;
        let mut bound = hello_context(profile_id, credential_id)?;
        bound.extend_from_slice(key);
        Ok(platform::protect(bound)?)
    }

    pub fn seal_hello_v2(
        &self,
        profile_id: &str,
        credential_id: &str,
        envelope_json: Vec<u8>,
    ) -> Result<Vec<u8>, StoreError> {
        self.verify_hello_profile(profile_id)?;
        validate_hello_ids(profile_id, credential_id)?;
        Ok(platform::protect_with_magic(HELLO_V2_MAGIC, envelope_json)?)
    }

    pub fn open_hello_v2_envelope(&self, protected: &[u8]) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        Ok(Zeroizing::new(platform::unprotect_with_magic(
            HELLO_V2_MAGIC,
            protected.to_vec(),
        )?))
    }

    pub fn read_hello_protected(
        &self,
        profile_id: &str,
        credential_id: &str,
    ) -> Result<Vec<u8>, StoreError> {
        validate_hello_ids(profile_id, credential_id)?;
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
        Ok(serde_json::from_value(passkey["protected"].clone())?)
    }

    pub fn open_hello_key(
        &self,
        profile_id: &str,
        credential_id: &str,
    ) -> Result<Zeroizing<[u8; 32]>, StoreError> {
        let context = hello_context(profile_id, credential_id)?;
        let bytes = self.read_hello_protected(profile_id, credential_id)?;
        let bound = Zeroizing::new(platform::unprotect_required(bytes)?);
        let key = bound
            .strip_prefix(context.as_slice())
            .filter(|value| value.len() == 32)
            .ok_or(StoreError::DeviceUnlockUnavailable)?;
        let mut result = Zeroizing::new([0; 32]);
        result.copy_from_slice(key);
        Ok(result)
    }

    /// Clears `passkey.protected` for a profile's `windows-consent` enrollment (idempotently).
    /// Returns any matching `credentialId` found on that profile.
    pub fn clear_hello_protected(
        &self,
        profile_id: &str,
        credential_id: Option<&str>,
    ) -> Result<Option<String>, StoreError> {
        validate_hello_id(profile_id, 36)?;
        if let Some(cid) = credential_id {
            validate_hello_id(cid, 43)?;
        }
        let _lock = lock_directory(&self.0)?;
        let mut current = self.read_current()?;
        let mut found_credential = None;
        let mut changed = false;
        for vault in &mut current.data.vaults {
            if vault.get("id").and_then(Value::as_str) != Some(profile_id) {
                continue;
            }
            let Some(Value::Object(passkey)) = vault.get_mut("passkey") else {
                break;
            };
            if passkey.get("method").and_then(Value::as_str) != Some("windows-consent") {
                break;
            }
            let stored_cid = passkey
                .get("credentialId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(expected) = credential_id
                && stored_cid.as_deref() != Some(expected)
            {
                break;
            }
            found_credential = stored_cid;
            if passkey.remove("protected").is_some() {
                changed = true;
            }
            break;
        }
        if changed {
            current.revision = current
                .revision
                .checked_add(1)
                .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
            self.write_snapshot(&current)?;
        }
        Ok(found_credential)
    }

    pub fn pin_backup_directory(&self, path: &Path) -> Result<(), StoreError> {
        let normalized = normalize_backup_pin(path)?;
        let _lock = lock_directory(&self.0)?;
        let mut pins = self.read_backup_pins()?;
        if !pins.directories.iter().any(|entry| entry == &normalized) {
            if pins.directories.len() >= MAX_BACKUP_PINS {
                pins.directories.remove(0);
            }
            pins.directories.push(normalized);
            let bytes = serde_json::to_vec(&pins)?;
            let encrypted = platform::protect(bytes)?;
            write_file(&self.0.join(BACKUP_PINS_FILE), &encrypted)?;
        }
        Ok(())
    }

    pub fn is_backup_directory_pinned(&self, path: &Path) -> Result<bool, StoreError> {
        let Ok(normalized) = normalize_backup_pin(path) else {
            return Ok(false);
        };
        let _lock = lock_directory(&self.0)?;
        let pins = self.read_backup_pins()?;
        Ok(pins.directories.iter().any(|entry| entry == &normalized))
    }

    fn write_snapshot(&self, snapshot: &ClientSnapshot) -> Result<(), StoreError> {
        let bytes = serde_json::to_vec(snapshot)?;
        if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
            return Err(StoreError::SnapshotTooLarge);
        }
        let encrypted = platform::protect(bytes)?;
        write_file(&self.0.join("profiles.dat"), &encrypted)?;
        Ok(())
    }

    fn read_backup_pins(&self) -> Result<BackupPins, StoreError> {
        match read_snapshot(&self.0.join(BACKUP_PINS_FILE)) {
            Ok(bytes) => Ok(serde_json::from_slice(&platform::unprotect_required(
                bytes,
            )?)?),
            Err(StoreError::Io(error)) if error.kind() == io::ErrorKind::NotFound => {
                Ok(BackupPins::default())
            }
            Err(error) => Err(error),
        }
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

pub fn validate_hello_ids(profile_id: &str, credential_id: &str) -> Result<(), StoreError> {
    validate_hello_id(profile_id, 36)?;
    validate_hello_id(credential_id, 43)?;
    Ok(())
}

fn validate_hello_id(id: &str, expected_len: usize) -> Result<(), StoreError> {
    if id.len() != expected_len
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err(StoreError::DeviceUnlockUnavailable);
    }
    Ok(())
}

pub fn hello_v2_context(profile_id: &str, credential_id: &str) -> Result<Vec<u8>, StoreError> {
    validate_hello_ids(profile_id, credential_id)?;
    Ok(format!("hirz/windows-consent/v2:{profile_id}:{credential_id}:").into_bytes())
}

fn hello_context(profile_id: &str, credential_id: &str) -> Result<Vec<u8>, StoreError> {
    validate_hello_ids(profile_id, credential_id)?;
    Ok(format!("hirz/windows-consent/v1:{profile_id}:{credential_id}:").into_bytes())
}

pub fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{rest}"));
            }
            if let Some(rest) = raw.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

fn normalize_backup_pin(path: &Path) -> Result<String, StoreError> {
    let canonical = strip_verbatim_prefix(fs::canonicalize(path)?);
    let text = canonical
        .into_os_string()
        .into_string()
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?;
    #[cfg(windows)]
    {
        Ok(text.to_lowercase())
    }
    #[cfg(not(windows))]
    {
        Ok(text)
    }
}
