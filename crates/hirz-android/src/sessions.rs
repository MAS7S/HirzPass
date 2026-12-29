//! Unlocked vaults behind opaque handles. The data key stays in this library and is wiped with its vault.

use std::{
    collections::BTreeMap,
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

struct State {
    vaults: BTreeMap<i64, Arc<Vault>>,
    /// Unlocks that are at work. They use time and memory until they end, also after `close_all`.
    unlocking: usize,
    /// How often `close_all` ran. An unlock from an earlier round does not open its vault.
    round: u64,
}

pub struct Sessions(Mutex<State>);

impl Sessions {
    pub const fn new() -> Self {
        Self(Mutex::new(State {
            vaults: BTreeMap::new(),
            unlocking: 0,
            round: 0,
        }))
    }

    pub fn unlock_with_password(&self, password: &[u8], header: &str) -> Result<i64> {
        self.open(|| Ok(Vault::unlock(password, parse(header)?)?))
    }

    /// `secret` is the 32 bytes that the device keeps behind its owner check.
    pub fn unlock_with_device(&self, secret: &[u8], header: &str, envelope: &str) -> Result<i64> {
        self.open(|| {
            Ok(Vault::unlock_with_passkey(
                secret,
                parse(header)?,
                parse(envelope)?,
            )?)
        })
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
        let vault = self.lock().vaults.remove(&handle);
        drop(vault);
    }

    /// Closes every vault, each as `close` does. One that is being unlocked right now does not open any more.
    pub fn close_all(&self) {
        let mut state = self.lock();
        state.round += 1;
        let vaults = std::mem::take(&mut state.vaults);
        drop(state);
        drop(vaults);
    }

    /// The place is taken before the slow and large key derivation, so too many vaults are refused at once, and calls at the
    /// same time cannot start more derivations than there are places.
    fn open(&self, unlock: impl FnOnce() -> Result<Vault>) -> Result<i64> {
        let place = self.reserve()?;
        let vault = Arc::new(unlock()?);
        loop {
            // Random, so an old or invented handle never reaches a vault that was opened later.
            // Taken before the lock, because the system may let the first caller wait.
            let handle = getrandom::u64()
                .map_err(|_| VaultError::RandomnessUnavailable)?
                .cast_signed();
            let mut state = self.lock();
            if state.round != place.round {
                return Err(VaultError::Locked.into());
            }
            if handle != 0 && !state.vaults.contains_key(&handle) {
                state.vaults.insert(handle, vault);
                return Ok(handle);
            }
        }
    }

    fn reserve(&self) -> Result<Place<'_>> {
        let mut state = self.lock();
        if state.vaults.len() + state.unlocking >= MAX_SESSIONS {
            return Err(CoreError::TooManySessions);
        }
        state.unlocking += 1;
        Ok(Place {
            sessions: self,
            round: state.round,
        })
    }

    fn vault(&self, handle: i64) -> Result<Arc<Vault>> {
        let vault = self.lock().vaults.get(&handle).cloned();
        Ok(vault.ok_or(VaultError::Locked)?)
    }

    /// Every change of the state is a single step, so it is sound even after a panic elsewhere.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The place of an unlock that is at work. Free again when it ends in any way, also with a panic.
struct Place<'a> {
    sessions: &'a Sessions,
    round: u64,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        self.sessions.lock().unlocking -= 1;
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
