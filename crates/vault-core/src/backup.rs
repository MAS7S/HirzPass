use std::collections::HashSet;

use sha2::{Digest, Sha256};

use crate::crypto::{
    NONCE_BYTES, TAG_BYTES, associated_data, decode_ciphertext, decode_fixed, open, seal,
};
use crate::wire::{check_version, decode_id};
use crate::{
    Backup, BackupRecord, FORMAT_VERSION, MAX_RECORD_BYTES, PasskeyEnvelope, RecoveryEnvelope,
    Result, Vault, VaultError,
};

const BACKUP_DOMAIN: &[u8] = b"password-vault/backup";

impl Vault {
    /// Authenticates an ordered snapshot of already encrypted records for portable storage.
    pub fn export_backup(&self, records: Vec<BackupRecord>) -> Result<Backup> {
        let key = self.key()?;
        let aad = self.backup_aad(&records)?;
        for record in &records {
            self.open_record(&record.id, &record.envelope)?;
        }
        let (nonce, tag) = seal(key, &aad, &mut [])?;
        Ok(Backup {
            version: FORMAT_VERSION,
            header: self.header().clone(),
            records,
            nonce,
            tag,
        })
    }

    /// Opens a session only after the snapshot and all of its records authenticate.
    pub fn import_backup(master_password: &[u8], backup: &Backup) -> Result<Self> {
        check_version(backup.version)?;
        let vault = Self::unlock(master_password, backup.header.clone())?;
        vault.authenticate_backup(backup)?;
        Ok(vault)
    }

    pub fn recover_backup(
        code: &str,
        backup: &Backup,
        envelope: &RecoveryEnvelope,
    ) -> Result<Self> {
        check_version(backup.version)?;
        let vault = Self::unlock_with_recovery(code, backup.header.clone(), envelope)?;
        vault.authenticate_backup(backup)?;
        Ok(vault)
    }

    pub fn import_with_passkey(
        secret: &[u8],
        backup: &Backup,
        envelope: PasskeyEnvelope,
    ) -> Result<Self> {
        check_version(backup.version)?;
        let vault = Self::unlock_with_passkey(secret, backup.header.clone(), envelope)?;
        vault.authenticate_backup(backup)?;
        Ok(vault)
    }

    fn authenticate_backup(&self, backup: &Backup) -> Result<()> {
        let nonce = decode_fixed(&backup.nonce)?;
        let tag = decode_ciphertext(&backup.tag, TAG_BYTES..=TAG_BYTES)?;
        let aad = self.backup_aad(&backup.records)?;
        open(self.key()?, &aad, nonce, tag)?;
        for record in &backup.records {
            self.open_record(&record.id, &record.envelope)?;
        }
        Ok(())
    }

    fn backup_aad(&self, records: &[BackupRecord]) -> Result<Vec<u8>> {
        let mut digest = Sha256::new();
        let mut ids = HashSet::new();
        digest.update((records.len() as u64).to_be_bytes());
        for record in records {
            let id = decode_id(&record.id)?;
            if !ids.insert(id) {
                return Err(VaultError::InvalidInput("duplicate backup record ID"));
            }

            let envelope = &record.envelope;
            let nonce = decode_fixed::<NONCE_BYTES>(&envelope.nonce)?;
            let ciphertext = &envelope.ciphertext;
            let max_encoded = ((MAX_RECORD_BYTES + 1 + TAG_BYTES) * 4).div_ceil(3);
            if ciphertext.len() > max_encoded {
                return Err(VaultError::InvalidEncoding);
            }
            digest.update(id);
            digest.update(envelope.version.to_be_bytes());
            digest.update(envelope.revision.to_be_bytes());
            digest.update(nonce);
            digest.update((ciphertext.len() as u32).to_be_bytes());
            digest.update(ciphertext.as_bytes());
        }
        Ok(associated_data(BACKUP_DOMAIN, &self.id, &digest.finalize()))
    }
}
