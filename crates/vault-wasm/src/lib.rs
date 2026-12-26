#![forbid(unsafe_code)]

mod record_list;

use js_sys::{Array, Uint8Array};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use vault_core::{
    Backup, BackupRecord, MAX_GENERATED_PASSWORD_LENGTH, MAX_MASTER_PASSWORD_BYTES,
    MAX_RECORD_BYTES, PasswordOptions, RecordEnvelope, RecordPayload, Vault, VaultError,
    generate_password,
};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

/// Room for the longest code typed with separators.
const MAX_RECOVERY_INPUT_BYTES: usize = 256;
/// The text of a whole vault for its list, far above any real one.
const MAX_LIST_BYTES: usize = 256 * 1024 * 1024;

/// Run the session inside a dedicated Web Worker to keep Argon2 off the UI thread.
#[wasm_bindgen]
pub struct VaultSession {
    vault: Vault,
}

#[wasm_bindgen]
impl VaultSession {
    /// Consumes and clears the caller's UTF-8 password bytes.
    pub fn create(master_password: Uint8Array) -> Result<VaultSession, JsError> {
        let password = take_secret(master_password, MAX_MASTER_PASSWORD_BYTES)?;
        let vault = Vault::create(&password).map_err(vault_error)?;
        Ok(Self { vault })
    }

    /// Consumes and clears the caller's UTF-8 password bytes.
    pub fn unlock(master_password: Uint8Array, header_json: &str) -> Result<VaultSession, JsError> {
        let password = take_secret(master_password, MAX_MASTER_PASSWORD_BYTES)?;
        let header = parse_json(header_json)?;
        let vault = Vault::unlock(&password, header).map_err(vault_error)?;
        Ok(Self { vault })
    }

    #[wasm_bindgen(js_name = changeMasterPassword)]
    pub fn change_master_password(
        current_password: Uint8Array,
        new_password: Uint8Array,
        header_json: &str,
    ) -> Result<String, JsError> {
        let current = take_secret(current_password, MAX_MASTER_PASSWORD_BYTES);
        let new = take_secret(new_password, MAX_MASTER_PASSWORD_BYTES)?;
        let vault = Vault::unlock(&current?, parse_json(header_json)?).map_err(vault_error)?;
        write_json(&vault.rewrap_master_password(&new).map_err(vault_error)?)
    }

    #[wasm_bindgen(js_name = issueRecovery)]
    pub fn issue_recovery(
        master_password: Uint8Array,
        header_json: &str,
    ) -> Result<String, JsError> {
        let password = take_secret(master_password, MAX_MASTER_PASSWORD_BYTES)?;
        let vault = Vault::unlock(&password, parse_json(header_json)?).map_err(vault_error)?;
        let (code, envelope) = vault.issue_recovery_key().map_err(vault_error)?;
        #[derive(Serialize)]
        struct IssuedRecovery<'a> {
            code: &'a str,
            envelope: vault_core::RecoveryEnvelope,
        }
        write_json(&IssuedRecovery {
            code: code.as_str(),
            envelope,
        })
    }

    #[wasm_bindgen(js_name = prepareRecoveryReset)]
    pub fn prepare_recovery_reset(
        master_password: Uint8Array,
        header_json: &str,
    ) -> Result<String, JsError> {
        let password = take_secret(master_password, MAX_MASTER_PASSWORD_BYTES)?;
        let vault = Vault::unlock(&password, parse_json(header_json)?).map_err(vault_error)?;
        let (code, envelope) = vault.issue_recovery_key().map_err(vault_error)?;
        let header = vault
            .rewrap_master_password(&password)
            .map_err(vault_error)?;
        #[derive(Serialize)]
        struct RecoveryReset<'a> {
            code: &'a str,
            envelope: vault_core::RecoveryEnvelope,
            header: vault_core::VaultHeader,
        }
        write_json(&RecoveryReset {
            code: code.as_str(),
            envelope,
            header,
        })
    }

    #[wasm_bindgen(js_name = recoverHeader)]
    pub fn recover_header(
        code: Uint8Array,
        password: Uint8Array,
        header_json: &str,
        envelope_json: &str,
    ) -> Result<String, JsError> {
        let code = take_secret(code, MAX_RECOVERY_INPUT_BYTES);
        let password = take_secret(password, MAX_MASTER_PASSWORD_BYTES)?;
        let code = code?;
        let code = std::str::from_utf8(&code).map_err(|_| JsError::new("invalid recovery code"))?;
        let vault = Vault::unlock_with_recovery(
            code,
            parse_json(header_json)?,
            &parse_json(envelope_json)?,
        )
        .map_err(vault_error)?;
        write_json(
            &vault
                .rewrap_master_password(&password)
                .map_err(vault_error)?,
        )
    }

    #[wasm_bindgen(js_name = wrapForPasskey)]
    pub fn wrap_for_passkey(
        prf: Uint8Array,
        master_password: Uint8Array,
        header_json: &str,
    ) -> Result<String, JsError> {
        let prf = take_secret(prf, 32);
        let password = take_secret(master_password, MAX_MASTER_PASSWORD_BYTES)?;
        let prf = prf?;
        let vault = Vault::unlock(&password, parse_json(header_json)?).map_err(vault_error)?;
        write_json(&vault.wrap_for_passkey(&prf).map_err(vault_error)?)
    }

    #[wasm_bindgen(js_name = unlockWithPasskey)]
    pub fn unlock_with_passkey(
        prf: Uint8Array,
        header_json: &str,
        envelope_json: &str,
    ) -> Result<VaultSession, JsError> {
        let prf = take_secret(prf, 32)?;
        let header = parse_json(header_json)?;
        let envelope = parse_json(envelope_json)?;
        let vault = Vault::unlock_with_passkey(&prf, header, envelope).map_err(vault_error)?;
        Ok(Self { vault })
    }

    #[wasm_bindgen(js_name = headerJson)]
    pub fn header_json(&self) -> Result<String, JsError> {
        write_json(self.vault.header())
    }

    #[wasm_bindgen(js_name = isUnlocked)]
    pub fn is_unlocked(&self) -> bool {
        self.vault.is_unlocked()
    }

    pub fn lock(&mut self) {
        self.vault.lock();
    }

    /// Consumes and clears the caller's plaintext bytes.
    #[wasm_bindgen(js_name = sealRecord)]
    pub fn seal_record(
        &self,
        id: &str,
        revision: f64,
        payload: Uint8Array,
    ) -> Result<String, JsError> {
        let payload = take_secret(payload, MAX_RECORD_BYTES)?;
        let revision = record_revision(revision)?;
        let envelope = self
            .vault
            .seal_record(id, revision, &payload)
            .map_err(vault_error)?;
        write_json(&envelope)
    }

    #[wasm_bindgen(js_name = createSitePasskey)]
    pub fn create_site_passkey(
        &self,
        id: &str,
        rp: &str,
        alg: Option<i32>,
    ) -> Result<String, JsError> {
        write_json(
            &self
                .vault
                .create_site_passkey_with_alg(id, rp, alg.unwrap_or(-7))
                .map_err(vault_error)?,
        )
    }

    #[wasm_bindgen(js_name = signSitePasskey)]
    pub fn sign_site_passkey(
        &self,
        id: &str,
        sealed: &str,
        rp: &str,
        credential_id: &str,
        client_hash: &[u8],
    ) -> Result<String, JsError> {
        write_json(
            &self
                .vault
                .sign_site_passkey(id, &parse_json(sealed)?, rp, credential_id, client_hash)
                .map_err(vault_error)?,
        )
    }

    #[wasm_bindgen(js_name = sealDeletion)]
    pub fn seal_deletion(&self, id: &str, revision: f64) -> Result<String, JsError> {
        let revision = record_revision(revision)?;
        let envelope = self
            .vault
            .seal_deletion(id, revision)
            .map_err(vault_error)?;
        write_json(&envelope)
    }

    /// The caller should clear returned bytes after using them. Deletions return undefined.
    #[wasm_bindgen(js_name = openRecord)]
    pub fn open_record(
        &self,
        id: &str,
        envelope_json: &str,
    ) -> Result<Option<Uint8Array>, JsError> {
        let envelope: RecordEnvelope = parse_json(envelope_json)?;
        match self.vault.open_record(id, &envelope).map_err(vault_error)? {
            RecordPayload::Active(payload) => Ok(Some(copy_out(&payload))),
            RecordPayload::Deleted => Ok(None),
        }
    }

    /// Opens many records in one call. A deletion gives null, and a record that cannot be opened gives undefined.
    /// The caller should clear the returned bytes after using them.
    #[wasm_bindgen(js_name = openRecords)]
    pub fn open_records(&self, rows_json: &str) -> Result<Array, JsError> {
        #[derive(Deserialize)]
        struct Row {
            id: String,
            envelope: serde_json::Value,
        }
        if !self.vault.is_unlocked() {
            return Err(vault_error(VaultError::Locked));
        }
        let rows: Vec<Row> = parse_json(rows_json)?;
        Ok(rows
            .into_iter()
            .map(|row| {
                let opened = serde_json::from_value::<RecordEnvelope>(row.envelope)
                    .ok()
                    .and_then(|envelope| self.vault.open_record(&row.id, &envelope).ok());
                match opened {
                    Some(RecordPayload::Active(payload)) => copy_out(&payload).into(),
                    Some(RecordPayload::Deleted) => JsValue::NULL,
                    None => JsValue::UNDEFINED,
                }
            })
            .collect())
    }

    #[wasm_bindgen(js_name = exportBackup)]
    pub fn export_backup(&self, records_json: &str) -> Result<String, JsError> {
        let records: Vec<BackupRecord> = parse_json(records_json)?;
        let backup = self.vault.export_backup(records).map_err(vault_error)?;
        write_json(&backup)
    }

    /// Verifies the snapshot before the caller writes any imported records to storage.
    #[wasm_bindgen(js_name = importBackup)]
    pub fn import_backup(
        master_password: Uint8Array,
        backup_json: &str,
    ) -> Result<VaultSession, JsError> {
        let password = take_secret(master_password, MAX_MASTER_PASSWORD_BYTES)?;
        let backup: Backup = parse_json(backup_json)?;
        let vault = Vault::import_backup(&password, &backup).map_err(vault_error)?;
        Ok(Self { vault })
    }
}

#[wasm_bindgen(js_name = newRecordId)]
pub fn new_record_id() -> Result<String, JsError> {
    Vault::new_record_id().map_err(vault_error)
}

/// The caller should clear returned password bytes after using them.
#[wasm_bindgen(js_name = generatePassword)]
pub fn generate(
    length: f64,
    uppercase: bool,
    lowercase: bool,
    digits: bool,
    symbols: bool,
) -> Result<Uint8Array, JsError> {
    if length.fract() != 0.0 || !(8.0..=MAX_GENERATED_PASSWORD_LENGTH as f64).contains(&length) {
        return Err(JsError::new(
            "generated password must have 8 to 256 characters",
        ));
    }
    let options = PasswordOptions {
        length: length as usize,
        uppercase,
        lowercase,
        digits,
        symbols,
    };
    let password = generate_password(&options).map_err(vault_error)?;
    Ok(copy_out(&password))
}

fn record_revision(value: f64) -> Result<u32, JsError> {
    if value.fract() != 0.0 || !(1.0..=f64::from(u32::MAX)).contains(&value) {
        return Err(JsError::new("record revision must be a positive uint32"));
    }
    Ok(value as u32)
}

fn take_secret(input: Uint8Array, max: usize) -> Result<Zeroizing<Vec<u8>>, JsError> {
    let length = input.length();
    if length as usize > max {
        input.fill(0, 0, length);
        return Err(JsError::new("secret input is too large"));
    }
    let mut secret = Zeroizing::new(vec![0; length as usize]);
    input.copy_to(secret.as_mut_slice());
    input.fill(0, 0, length);
    Ok(secret)
}

fn copy_out(secret: &[u8]) -> Uint8Array {
    let output = Uint8Array::new_with_length(secret.len() as u32);
    output.copy_from(secret);
    output
}

fn parse_json<T: DeserializeOwned>(json: &str) -> Result<T, JsError> {
    serde_json::from_str(json).map_err(|_| JsError::new("invalid vault JSON"))
}

fn write_json(value: &impl Serialize) -> Result<String, JsError> {
    serde_json::to_string(value).map_err(|_| JsError::new("cannot serialize vault JSON"))
}

fn vault_error(error: VaultError) -> JsError {
    JsError::new(&error.to_string())
}
