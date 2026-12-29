//! Unlocked vaults behind opaque handles. The data key stays in this library and is wiped with its vault.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use serde::{Serialize, de::DeserializeOwned};
use vault_core::{RecordEnvelope, RecordPayload, Vault, VaultError};
use zeroize::Zeroizing;

/// Far more than the app opens at once. More means that a caller forgets to close its vaults.
pub const MAX_SESSIONS: usize = 16;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum CoreError {
    #[error(transparent)]
    Vault(#[from] VaultError),
    #[error("invalid vault data")]
    InvalidJson,
    #[error("too many open vaults")]
    TooManySessions,
}

pub type Result<T> = std::result::Result<T, CoreError>;

#[derive(Default)]
pub struct Sessions(Mutex<Option<HashMap<i64, Arc<Vault>>>>);

impl Sessions {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }

    pub fn unlock_with_password(&self, password: &[u8], header: &str) -> Result<i64> {
        self.keep(Vault::unlock(password, parse(header)?)?)
    }

    /// `secret` is the 32 bytes that the device keeps behind its owner check.
    pub fn unlock_with_device(&self, secret: &[u8], header: &str, envelope: &str) -> Result<i64> {
        self.keep(Vault::unlock_with_passkey(
            secret,
            parse(header)?,
            parse(envelope)?,
        )?)
    }

    pub fn seal_record(
        &self,
        handle: i64,
        id: &str,
        revision: i64,
        payload: &[u8],
    ) -> Result<String> {
        let vault = self.vault(handle)?;
        write(&vault.seal_record(id, record_revision(revision)?, payload)?)
    }

    pub fn seal_deletion(&self, handle: i64, id: &str, revision: i64) -> Result<String> {
        let vault = self.vault(handle)?;
        write(&vault.seal_deletion(id, record_revision(revision)?)?)
    }

    /// A deletion gives `None`. The payload is passed on byte for byte and never parsed here.
    pub fn open_record(
        &self,
        handle: i64,
        id: &str,
        envelope: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let vault = self.vault(handle)?;
        match vault.open_record(id, &parse::<RecordEnvelope>(envelope)?)? {
            RecordPayload::Active(payload) => Ok(Some(payload)),
            RecordPayload::Deleted => Ok(None),
        }
    }

    /// The key is wiped here, or when a call that is still running on this vault ends.
    pub fn close(&self, handle: i64) {
        let vault = self
            .lock()
            .as_mut()
            .and_then(|vaults| vaults.remove(&handle));
        drop(vault);
    }

    fn keep(&self, vault: Vault) -> Result<i64> {
        loop {
            // Random, so an old or invented handle never reaches a vault that was opened later.
            // Taken before the lock, because the system may let the first caller wait.
            let handle = getrandom::u64()
                .map_err(|_| VaultError::RandomnessUnavailable)?
                .cast_signed();
            let mut vaults = self.lock();
            let vaults = vaults.get_or_insert_with(HashMap::new);
            if vaults.len() >= MAX_SESSIONS {
                return Err(CoreError::TooManySessions);
            }
            if handle != 0 && !vaults.contains_key(&handle) {
                vaults.insert(handle, Arc::new(vault));
                return Ok(handle);
            }
        }
    }

    fn vault(&self, handle: i64) -> Result<Arc<Vault>> {
        let vaults = self.lock();
        let vault = vaults.as_ref().and_then(|vaults| vaults.get(&handle));
        Ok(vault.cloned().ok_or(VaultError::Locked)?)
    }

    /// Every change of the map is a single step, so it is sound even after a panic elsewhere.
    fn lock(&self) -> MutexGuard<'_, Option<HashMap<i64, Arc<Vault>>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn record_revision(value: i64) -> Result<u32> {
    // Zero is refused by the vault itself.
    Ok(u32::try_from(value).map_err(|_| VaultError::InvalidInput("invalid record revision"))?)
}

fn parse<T: DeserializeOwned>(json: &str) -> Result<T> {
    serde_json::from_str(json).map_err(|_| CoreError::InvalidJson)
}

fn write<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|_| CoreError::InvalidJson)
}

#[cfg(test)]
mod tests;
