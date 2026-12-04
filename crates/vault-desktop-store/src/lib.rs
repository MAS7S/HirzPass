#![deny(unsafe_code)]

#[allow(unsafe_code)]
mod platform;

pub mod client;

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use vault_core::{
    Backup, BackupRecord, PasskeyEnvelope, RecoveryEnvelope, Vault, VaultError, VaultHeader,
};
use zeroize::Zeroizing;

const MAX_SNAPSHOT_BYTES: u64 = 128 * 1024 * 1024;
const MAX_LOCAL_BYTES: u64 = MAX_SNAPSHOT_BYTES + 4096;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Format(#[from] serde_json::Error),
    #[error(transparent)]
    Vault(#[from] VaultError),
    #[error("this application directory already contains a vault")]
    AlreadyExists,
    #[error("another process holds the vault storage lock")]
    Busy,
    #[error("this vault or backup has no recovery key configured")]
    RecoveryUnavailable,
    #[error("device unlock is not available for this vault")]
    DeviceUnlockUnavailable,
    #[error("the vault file exceeds the supported 128 MiB size")]
    SnapshotTooLarge,
}

type Result<T> = std::result::Result<T, StoreError>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PortableVault {
    backup: Backup,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recovery: Option<RecoveryEnvelope>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BackupFile {
    Desktop(PortableVault),
    Web(Backup),
}

impl PortableVault {
    pub fn read(path: &Path) -> Result<Self> {
        Self::from_bytes(&read_snapshot(path)?)
    }

    fn from_bytes(bytes: &[u8]) -> Result<Self> {
        if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
            return Err(StoreError::SnapshotTooLarge);
        }
        match serde_json::from_slice(bytes)? {
            BackupFile::Desktop(data) => Ok(data),
            BackupFile::Web(backup) => Ok(Self {
                backup,
                recovery: None,
            }),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DeviceUnlock {
    header: VaultHeader,
    credential: Vec<u8>,
    salt: [u8; 32],
    wrapper: PasskeyEnvelope,
}

/// Owns exclusive access to an encrypted vault in a private application data directory.
pub struct DesktopVault {
    data_dir: PathBuf,
    vault: Vault,
    records: Vec<BackupRecord>,
    recovery: Option<RecoveryEnvelope>,
    _lock: File,
}

impl DesktopVault {
    pub fn create(data_dir: &Path, password: &[u8]) -> Result<Self> {
        let lock = lock_directory(data_dir)?;
        require_empty(data_dir)?;
        let session = Self::new(data_dir, lock, Vault::create(password)?, Vec::new(), None);
        session.persist(&session.vault, &session.records, None)?;
        Ok(session)
    }

    /// Migrates a portable encrypted web backup after authenticating the entire snapshot.
    pub fn import(data_dir: &Path, password: &[u8], backup: Backup) -> Result<Self> {
        Self::import_portable(
            data_dir,
            password,
            PortableVault {
                backup,
                recovery: None,
            },
        )
    }

    pub fn import_portable(
        data_dir: &Path,
        password: &[u8],
        document: PortableVault,
    ) -> Result<Self> {
        let lock = lock_directory(data_dir)?;
        require_empty(data_dir)?;
        let vault = Vault::import_backup(password, &document.backup)?;
        let session = Self::new(
            data_dir,
            lock,
            vault,
            document.backup.records,
            document.recovery,
        );
        session.persist(&session.vault, &session.records, session.recovery.as_ref())?;
        Ok(session)
    }

    pub fn import_encrypted_records(
        data_dir: &Path,
        password: &[u8],
        header: VaultHeader,
        records: Vec<BackupRecord>,
    ) -> Result<Self> {
        let lock = lock_directory(data_dir)?;
        require_empty(data_dir)?;
        let vault = Vault::unlock(password, header)?;
        let session = Self::new(data_dir, lock, vault, records, None);
        session.persist(&session.vault, &session.records, None)?;
        Ok(session)
    }

    pub fn open(data_dir: &Path, password: &[u8]) -> Result<Self> {
        let lock = lock_directory(data_dir)?;
        let document = read_local(data_dir)?;
        let vault = Vault::import_backup(password, &document.backup)?;
        Ok(Self::new(
            data_dir,
            lock,
            vault,
            document.backup.records,
            document.recovery,
        ))
    }

    pub fn device_credential(data_dir: &Path) -> Result<Option<(Vec<u8>, [u8; 32])>> {
        let Some(device) = read_device(data_dir)? else {
            return Ok(None);
        };
        let local = read_local(data_dir)?;
        if local.backup.header != device.header {
            return Ok(None);
        }
        Ok(Some((device.credential, device.salt)))
    }

    pub fn open_with_device(data_dir: &Path, credential: &[u8], secret: &[u8]) -> Result<Self> {
        let lock = lock_directory(data_dir)?;
        let local = read_local(data_dir)?;
        let device = read_device(data_dir)?
            .filter(|device| {
                device.header == local.backup.header && device.credential == credential
            })
            .ok_or(StoreError::DeviceUnlockUnavailable)?;
        let vault = Vault::import_with_passkey(secret, &local.backup, device.wrapper)?;
        Ok(Self::new(
            data_dir,
            lock,
            vault,
            local.backup.records,
            local.recovery,
        ))
    }

    pub fn configure_device_unlock(
        &self,
        password: &[u8],
        credential: Vec<u8>,
        salt: [u8; 32],
        secret: &[u8],
    ) -> Result<()> {
        if credential.is_empty() || credential.len() > 4096 {
            return Err(StoreError::DeviceUnlockUnavailable);
        }
        let verified = Vault::unlock(password, self.vault.header().clone())?;
        let device = DeviceUnlock {
            header: self.vault.header().clone(),
            credential,
            salt,
            wrapper: verified.wrap_for_passkey(secret)?,
        };
        let bytes = platform::protect(serde_json::to_vec(&device)?)?;
        write_file(&self.data_dir.join("device-unlock.json"), &bytes)
    }

    pub fn remove_device_unlock(&self) -> Result<()> {
        remove_if_present(&self.data_dir.join("device-unlock.json"))
    }

    /// When importing a recovery backup, the target directory must not contain a vault.
    pub fn recover(
        data_dir: &Path,
        code: &str,
        new_password: &[u8],
        external: Option<PortableVault>,
    ) -> Result<Self> {
        let lock = lock_directory(data_dir)?;
        let document = match external {
            Some(document) => {
                require_empty(data_dir)?;
                document
            }
            None => read_local(data_dir)?,
        };
        let recovery = document
            .recovery
            .as_ref()
            .ok_or(StoreError::RecoveryUnavailable)?;
        let mut vault = Vault::recover_backup(code, &document.backup, recovery)?;
        vault.change_master_password(new_password)?;
        let session = Self::new(
            data_dir,
            lock,
            vault,
            document.backup.records,
            document.recovery,
        );
        session.persist(&session.vault, &session.records, session.recovery.as_ref())?;
        Ok(session)
    }

    pub fn vault(&self) -> &Vault {
        &self.vault
    }

    pub fn records(&self) -> &[BackupRecord] {
        &self.records
    }

    pub fn has_recovery(&self) -> bool {
        self.recovery.is_some()
    }

    /// Changes the active recovery key. Existing exported snapshots keep their original key.
    pub fn issue_recovery_key(&mut self, password: &[u8]) -> Result<Zeroizing<String>> {
        Vault::unlock(password, self.vault.header().clone())?;
        let (code, wrapper) = self.vault.issue_recovery_key()?;
        self.persist(&self.vault, &self.records, Some(&wrapper))?;
        self.recovery = Some(wrapper);
        Ok(code)
    }

    pub fn change_password(&mut self, old: &[u8], new: &[u8]) -> Result<()> {
        let mut vault = Vault::unlock(old, self.vault.header().clone())?;
        vault.change_master_password(new)?;
        self.persist(&vault, &self.records, self.recovery.as_ref())?;
        self.vault = vault;
        Ok(())
    }

    /// Adds verified records with fresh IDs and ciphertext in the receiving vault.
    pub fn import_items(&mut self, source: PortableVault, password: &[u8]) -> Result<usize> {
        let source_vault = Vault::import_backup(password, &source.backup)?;
        let mut records = self.records.clone();
        let original_count = records.len();
        for item in &source.backup.records {
            if let vault_core::RecordPayload::Active(payload) =
                source_vault.open_record(&item.id, &item.envelope)?
            {
                let id = Vault::new_record_id()?;
                let envelope = self.vault.seal_record(&id, 1, &payload)?;
                records.push(BackupRecord { id, envelope });
            }
        }
        let added = records.len() - original_count;
        if added != 0 {
            self.commit(records)?;
        }
        Ok(added)
    }

    pub fn verified_backup(&self) -> Result<Backup> {
        Ok(self.vault.export_backup(self.records.clone())?)
    }

    pub fn export(&self, path: &Path) -> Result<()> {
        let portable = Self::document(&self.vault, &self.records, self.recovery.as_ref())?;
        let mut output = OpenOptions::new().write(true).create_new(true).open(path)?;
        let result = output.write_all(&portable).and_then(|()| output.sync_all());
        if result.is_err() {
            drop(output);
            let _ = fs::remove_file(path);
        }
        Ok(result?)
    }

    pub fn backup_directory(&self) -> Result<Option<PathBuf>> {
        let settings = self.data_dir.join("backup-directory.json");
        if settings.try_exists()? {
            let bytes = read_snapshot(&settings)?;
            Ok(Some(serde_json::from_slice(&bytes)?))
        } else {
            Ok(None)
        }
    }

    pub fn configure_backups(&self, directory: &Path) -> Result<()> {
        let directory = directory.canonicalize()?;
        if !directory.is_dir() || directory.starts_with(self.data_dir.canonicalize()?) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "choose a folder outside the Hirz data directory",
            )
            .into());
        }
        self.write_rotating_backup(&directory)?;
        let bytes = serde_json::to_vec(&directory)?;
        write_file(&self.data_dir.join("backup-directory.json"), &bytes)
    }

    pub fn stop_backups(&self) -> Result<()> {
        let config = self.data_dir.join("backup-directory.json");
        if config.try_exists()? {
            fs::remove_file(config)?;
        }
        Ok(())
    }

    pub fn update_backup(&self) -> Result<bool> {
        let Some(directory) = self.backup_directory()? else {
            return Ok(false);
        };
        self.write_rotating_backup(&directory)?;
        Ok(true)
    }

    fn write_rotating_backup(&self, root: &Path) -> Result<()> {
        let directory = root.join(format!("Hirz-{}", self.vault.header().vault_id));
        // The selected root must still exist, so a disconnected volume fails visibly.
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        let first = directory.join("hirz-backup-1.json");
        let second = directory.join("hirz-backup-2.json");
        let updated = |path: &Path| {
            path.metadata()
                .and_then(|metadata| metadata.modified())
                .ok()
        };
        let target = if updated(&first) <= updated(&second) {
            first
        } else {
            second
        };
        let bytes = Self::document(&self.vault, &self.records, self.recovery.as_ref())?;
        write_file(&target, &bytes)
    }

    pub fn delete(&self, password: &[u8]) -> Result<()> {
        Vault::unlock(password, self.vault.header().clone())?;
        self.remove_device_unlock()?;
        fs::remove_file(self.data_dir.join("vault.json"))?;
        Ok(())
    }

    /// An interrupted write leaves the previous snapshot intact.
    pub fn commit(&mut self, records: Vec<BackupRecord>) -> Result<()> {
        self.persist(&self.vault, &records, self.recovery.as_ref())?;
        self.records = records;
        Ok(())
    }

    fn new(
        data_dir: &Path,
        lock: File,
        vault: Vault,
        records: Vec<BackupRecord>,
        recovery: Option<RecoveryEnvelope>,
    ) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            vault,
            records,
            recovery,
            _lock: lock,
        }
    }

    fn document(
        vault: &Vault,
        records: &[BackupRecord],
        recovery: Option<&RecoveryEnvelope>,
    ) -> Result<Vec<u8>> {
        let backup = vault.export_backup(records.to_vec())?;
        let bytes = serde_json::to_vec(&PortableVault {
            backup,
            recovery: recovery.cloned(),
        })?;
        if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
            return Err(StoreError::SnapshotTooLarge);
        }
        Ok(bytes)
    }

    fn persist(
        &self,
        vault: &Vault,
        records: &[BackupRecord],
        recovery: Option<&RecoveryEnvelope>,
    ) -> Result<()> {
        let bytes = platform::protect(Self::document(vault, records, recovery)?)?;
        write_file(&self.data_dir.join("vault.json"), &bytes)
    }
}

fn read_snapshot(path: &Path) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_LOCAL_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_LOCAL_BYTES {
        return Err(StoreError::SnapshotTooLarge);
    }
    Ok(bytes)
}

fn read_local(data_dir: &Path) -> Result<PortableVault> {
    let bytes = platform::unprotect(read_snapshot(&data_dir.join("vault.json"))?)?;
    PortableVault::from_bytes(&bytes)
}

fn read_device(data_dir: &Path) -> Result<Option<DeviceUnlock>> {
    let path = data_dir.join("device-unlock.json");
    match fs::read(path) {
        Ok(bytes) if bytes.len() <= 65_536 => {
            Ok(Some(serde_json::from_slice(&platform::unprotect(bytes)?)?))
        }
        Ok(_) => Err(StoreError::DeviceUnlockUnavailable),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn remove_if_present(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn require_empty(data_dir: &Path) -> Result<()> {
    require_new_file(&data_dir.join("vault.json"))
}

fn require_new_file(path: &Path) -> Result<()> {
    if path.try_exists()? {
        Err(StoreError::AlreadyExists)
    } else {
        Ok(())
    }
}

fn write_file(destination: &Path, bytes: &[u8]) -> Result<()> {
    let path = destination.with_file_name(format!(".hirz-{}.tmp", Vault::new_record_id()?));
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    let result = (|| {
        output.write_all(bytes)?;
        output.sync_all()?;
        drop(output);
        fs::rename(&path, destination)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&path);
    }
    result
}

fn lock_directory(data_dir: &Path) -> Result<File> {
    fs::create_dir_all(data_dir)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data_dir.join("vault.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => Err(StoreError::Busy),
        Err(std::fs::TryLockError::Error(error)) => Err(error.into()),
    }
}
