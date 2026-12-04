use std::{path::Path, sync::Mutex};

use jni::{
    JNIEnv,
    objects::{JByteArray, JClass, JString},
    sys::jstring,
};
use serde_json::{Value, json};
use vault_core::{BackupRecord, PasswordOptions, RecordPayload, Vault, generate_password};
use vault_desktop_store::{DesktopVault, PortableVault};
use zeroize::{Zeroize, Zeroizing};

static VAULT: Mutex<Option<DesktopVault>> = Mutex::new(None);

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_NativeVault_run(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    dir: JString<'_>,
    action: JString<'_>,
    parameters: JString<'_>,
    secret: JByteArray<'_>,
    replacement: JByteArray<'_>,
) -> jstring {
    let result = (|| -> Result<Value> {
        let current = Zeroizing::new(env.convert_byte_array(&secret)?);
        let next = Zeroizing::new(env.convert_byte_array(&replacement)?);
        let dir: String = env.get_string(&dir)?.into();
        let action: String = env.get_string(&action)?.into();
        let parameters: Zeroizing<String> = Zeroizing::new(env.get_string(&parameters)?.into());
        let parameters: Request<'_> = serde_json::from_str(&parameters)?;
        execute(Path::new(&dir), &action, parameters, &current, &next)
    })();
    let response = match result {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    };
    env.new_string(response.to_string())
        .map_or(std::ptr::null_mut(), JString::into_raw)
}

#[derive(serde::Deserialize)]
struct Request<'a> {
    #[serde(default)]
    id: &'a str,
    #[serde(default)]
    path: &'a str,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Account {
    #[serde(default)]
    title: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    categories: Vec<String>,
}

impl Drop for Account {
    fn drop(&mut self) {
        self.title.zeroize();
        self.username.zeroize();
        self.password.zeroize();
        self.url.zeroize();
        self.notes.zeroize();
        self.categories.zeroize();
    }
}

fn execute(
    dir: &Path,
    action: &str,
    request: Request<'_>,
    secret: &[u8],
    next: &[u8],
) -> Result<Value> {
    let mut state = VAULT.lock().map_err(|_| "vault session is unavailable")?;
    match action {
        "lock" => *state = None,
        "exists" => return Ok(json!(dir.join("vault.json").try_exists()?)),
        "create" => *state = Some(DesktopVault::create(dir, secret)?),
        "open" => *state = Some(DesktopVault::open(dir, secret)?),
        "import" => {
            *state = Some(DesktopVault::import_portable(
                dir,
                secret,
                PortableVault::read(Path::new(request.path))?,
            )?)
        }
        "mergeImport" => {
            let mut vault = DesktopVault::open(dir, secret)?;
            let added = vault.import_items(PortableVault::read(Path::new(request.path))?, next)?;
            *state = Some(vault);
            return Ok(json!(added));
        }
        "recover" => {
            let code = std::str::from_utf8(secret)?;
            let backup = if request.path.is_empty() {
                None
            } else {
                Some(PortableVault::read(Path::new(request.path))?)
            };
            *state = Some(DesktopVault::recover(dir, code, next, backup)?);
        }
        _ => {
            let vault = state.as_mut().ok_or("vault is locked")?;
            match action {
                "list" => {
                    let mut accounts = Vec::new();
                    for record in vault.records() {
                        if let RecordPayload::Active(payload) =
                            vault.vault().open_record(&record.id, &record.envelope)?
                        {
                            let fields: Account = serde_json::from_slice(&payload)?;
                            accounts.push(json!({
                                "id": record.id, "title": fields.title, "username": fields.username,
                                "categories": fields.categories,
                            }));
                        }
                    }
                    return Ok(json!(accounts));
                }
                "read" => {
                    let record = vault
                        .records()
                        .iter()
                        .find(|row| row.id == request.id)
                        .ok_or("account not found")?;
                    if let RecordPayload::Active(payload) =
                        vault.vault().open_record(&record.id, &record.envelope)?
                    {
                        return Ok(serde_json::from_slice(&payload)?);
                    }
                    return Err("account not found".into());
                }
                "save" => {
                    let account: Account =
                        serde_json::from_slice(secret).map_err(|_| "invalid account fields")?;
                    if account.title.trim().is_empty() {
                        return Err("enter an account title".into());
                    }
                    let mut records = vault.records().to_vec();
                    let body = Zeroizing::new(serde_json::to_vec(&account)?);
                    let id = if request.id.is_empty() {
                        Vault::new_record_id()?
                    } else {
                        request.id.to_owned()
                    };
                    if let Some(record) = records.iter_mut().find(|row| row.id == id) {
                        let revision = record
                            .envelope
                            .revision
                            .checked_add(1)
                            .ok_or("account revision limit reached")?;
                        record.envelope = vault.vault().seal_record(&id, revision, &body)?;
                    } else {
                        if !request.id.is_empty() {
                            return Err("account not found".into());
                        }
                        let envelope = vault.vault().seal_record(&id, 1, &body)?;
                        records.push(BackupRecord { id, envelope });
                    }
                    vault.commit(records)?;
                }
                "delete" => {
                    if !vault.records().iter().any(|row| row.id == request.id) {
                        return Err("account not found".into());
                    }
                    let records = vault
                        .records()
                        .iter()
                        .filter(|row| row.id != request.id)
                        .cloned()
                        .collect();
                    vault.commit(records)?;
                }
                "generate" => {
                    let bytes = generate_password(&PasswordOptions::default())?;
                    return Ok(json!(std::str::from_utf8(&bytes)?));
                }
                "recoveryKey" => return Ok(json!(vault.issue_recovery_key(secret)?.as_str())),
                "changePassword" => vault.change_password(secret, next)?,
                "export" => vault.export(Path::new(request.path))?,
                _ => return Err("unsupported vault operation".into()),
            }
        }
    }
    Ok(Value::Null)
}
