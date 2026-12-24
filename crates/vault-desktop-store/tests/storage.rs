use std::{fs, path::PathBuf};

use vault_core::{BackupRecord, RecordPayload, Vault};
use vault_desktop_store::{DesktopVault, StoreError};

const PASSWORD: &[u8] = b"desktop storage fixture password";
const SECRET: &[u8] = br#"{"title":"Desktop fixture","password":"plaintext sentinel"}"#;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!(
            "hirz-desktop-store-{}",
            Vault::new_record_id().unwrap()
        )))
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn imports_portable_backup_and_persists_encrypted_records() {
    let storage = TestDirectory::new();
    let original = Vault::create(PASSWORD).unwrap();
    let id = Vault::new_record_id().unwrap();
    let envelope = original.seal_record(&id, 1, SECRET).unwrap();
    let backup = original
        .export_backup(vec![BackupRecord {
            id: id.clone(),
            envelope,
        }])
        .unwrap();

    assert!(DesktopVault::import(&storage.0, b"wrong password", backup.clone()).is_err());
    assert!(!storage.0.join("vault.json").exists());
    let mut local = DesktopVault::import(&storage.0, PASSWORD, backup).unwrap();
    let next = local.vault().seal_record(&id, 2, SECRET).unwrap();
    local
        .commit(vec![BackupRecord {
            id: id.clone(),
            envelope: next,
        }])
        .unwrap();

    let bytes = fs::read(storage.0.join("vault.json")).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("plaintext sentinel"));
    assert!(matches!(
        DesktopVault::open(&storage.0, PASSWORD),
        Err(StoreError::Busy)
    ));
    drop(local);

    let reopened = DesktopVault::open(&storage.0, PASSWORD).unwrap();
    let saved = &reopened.records()[0];
    assert_eq!(saved.envelope.revision, 2);
    let RecordPayload::Active(plaintext) =
        reopened.vault().open_record(&id, &saved.envelope).unwrap()
    else {
        panic!("expected active vault record");
    };
    assert_eq!(&plaintext[..], SECRET);
    drop(reopened);
    assert!(matches!(
        DesktopVault::create(&storage.0, PASSWORD),
        Err(StoreError::AlreadyExists)
    ));
}

#[test]
fn rejected_snapshot_preserves_the_previous_file() {
    let storage = TestDirectory::new();
    let mut local = DesktopVault::create(&storage.0, PASSWORD).unwrap();
    let path = storage.0.join("vault.json");
    let original = fs::read(&path).unwrap();
    let foreign = Vault::create(PASSWORD).unwrap();
    let id = Vault::new_record_id().unwrap();
    let record = BackupRecord {
        envelope: foreign.seal_record(&id, 1, SECRET).unwrap(),
        id,
    };
    assert!(local.commit(vec![record]).is_err());
    assert_eq!(fs::read(path).unwrap(), original);
    assert!(local.records().is_empty());
}

#[test]
fn recovery_key_resets_password_locally_and_on_a_new_device() {
    let storage = TestDirectory::new();
    let migrated = TestDirectory::new();
    let backup = storage.0.join("portable.json");
    let mut local = DesktopVault::create(&storage.0, PASSWORD).unwrap();
    let id = Vault::new_record_id().unwrap();
    let envelope = local.vault().seal_record(&id, 1, SECRET).unwrap();
    local.commit(vec![BackupRecord { id, envelope }]).unwrap();

    assert!(local.issue_recovery_key(b"wrong password").is_err());
    let code = local.issue_recovery_key(PASSWORD).unwrap();
    assert_eq!(code.len(), 29);
    local.export(&backup).unwrap();
    assert!(local.export(&backup).is_err());
    assert!(!fs::read_to_string(&backup).unwrap().contains(code.as_str()));
    drop(local);

    let before = fs::read(storage.0.join("vault.json")).unwrap();
    let replacement = b"replacement master password";
    assert!(DesktopVault::recover(&storage.0, &"0".repeat(64), replacement, None).is_err());
    assert_eq!(fs::read(storage.0.join("vault.json")).unwrap(), before);

    let local = DesktopVault::recover(&storage.0, &code, replacement, None).unwrap();
    assert!(local.has_recovery());
    assert_eq!(local.records().len(), 1);
    drop(local);
    assert!(DesktopVault::open(&storage.0, PASSWORD).is_err());
    let mut local = DesktopVault::open(&storage.0, replacement).unwrap();
    let next = local.issue_recovery_key(replacement).unwrap();
    drop(local);
    assert!(DesktopVault::recover(&storage.0, &code, PASSWORD, None).is_err());
    drop(DesktopVault::recover(&storage.0, &next.to_lowercase(), PASSWORD, None).unwrap());

    let portable = vault_desktop_store::PortableVault::read(&backup).unwrap();
    let recovered = DesktopVault::recover(&migrated.0, &code, replacement, Some(portable)).unwrap();
    assert_eq!(recovered.records().len(), 1);
}

#[test]
fn automatic_backups_keep_two_portable_versions_outside_the_store() {
    let storage = TestDirectory::new();
    let backup_root = TestDirectory::new();
    fs::create_dir_all(&backup_root.0).unwrap();
    let mut local = DesktopVault::create(&storage.0, PASSWORD).unwrap();
    local.configure_backups(&backup_root.0).unwrap();
    let dir = backup_root
        .0
        .join(format!("Hirz-{}", local.vault().header().vault_id));
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

    let id = Vault::new_record_id().unwrap();
    let envelope = local.vault().seal_record(&id, 1, SECRET).unwrap();
    local.commit(vec![BackupRecord { id, envelope }]).unwrap();
    assert!(local.update_backup().unwrap());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
    local.stop_backups().unwrap();
    assert!(!local.update_backup().unwrap());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
}

#[cfg(windows)]
#[test]
fn windows_storage_uses_dpapi_but_exports_remain_portable() {
    let storage = TestDirectory::new();
    let local = DesktopVault::create(&storage.0, PASSWORD).unwrap();
    let protected = fs::read(storage.0.join("vault.json")).unwrap();
    assert!(protected.starts_with(b"HIRZ-DPAPI-1\0"));
    let portable = storage.0.join("portable.json");
    local.export(&portable).unwrap();
    assert!(vault_desktop_store::PortableVault::read(&portable).is_ok());
}

#[test]
fn device_secret_opens_only_the_matching_snapshot_and_is_inactive_after_rotation() {
    let storage = TestDirectory::new();
    let portable = storage.0.join("portable.json");
    let credential = vec![4; 32];
    let salt = [5; 32];
    let secret = [6; 32];
    let local = DesktopVault::create(&storage.0, PASSWORD).unwrap();
    assert!(
        local
            .configure_device_unlock(b"bad password", credential.clone(), salt, &secret)
            .is_err()
    );
    local
        .configure_device_unlock(PASSWORD, credential.clone(), salt, &secret)
        .unwrap();
    local.export(&portable).unwrap();
    assert!(!fs::read_to_string(portable).unwrap().contains("credential"));
    drop(local);
    assert!(DesktopVault::open_with_device(&storage.0, &[7; 32], &secret).is_err());
    assert!(DesktopVault::open_with_device(&storage.0, &credential, &[7; 32]).is_err());
    let mut opened = DesktopVault::open_with_device(&storage.0, &credential, &secret).unwrap();
    opened
        .change_password(PASSWORD, b"a new desktop vault password")
        .unwrap();
    drop(opened);
    assert!(
        DesktopVault::device_credential(&storage.0)
            .unwrap()
            .is_none()
    );
    assert!(DesktopVault::open_with_device(&storage.0, &credential, &secret).is_err());
}

#[test]
fn import_items_keeps_existing_records_and_reencrypts_the_import() {
    let origin = TestDirectory::new();
    let receiving = TestDirectory::new();
    let source_path = origin.0.join("portable.json");
    let mut source = DesktopVault::create(&origin.0, PASSWORD).unwrap();
    let id = Vault::new_record_id().unwrap();
    let sealed = source.vault().seal_record(&id, 1, SECRET).unwrap();
    source
        .commit(vec![BackupRecord {
            id: id.clone(),
            envelope: sealed.clone(),
        }])
        .unwrap();
    source.export(&source_path).unwrap();

    let mut target = DesktopVault::create(&receiving.0, PASSWORD).unwrap();
    let existing = target.vault().seal_record(&id, 1, b"existing").unwrap();
    target
        .commit(vec![BackupRecord {
            id: id.clone(),
            envelope: existing.clone(),
        }])
        .unwrap();
    let file = vault_desktop_store::PortableVault::read(&source_path).unwrap();
    assert!(target.import_items(file, b"wrong master password").is_err());
    let file = vault_desktop_store::PortableVault::read(&source_path).unwrap();
    assert_eq!(target.import_items(file, PASSWORD).unwrap(), 1);

    assert_eq!(target.records()[0].envelope, existing);
    let record = &target.records()[1];
    assert_ne!(record.id, id);
    assert_ne!(record.envelope, sealed);
    let RecordPayload::Active(plain) = target
        .vault()
        .open_record(&record.id, &record.envelope)
        .unwrap()
    else {
        panic!("expected active item");
    };
    assert_eq!(&plain[..], SECRET);
}

#[test]
fn client_store_rejects_stale_writes_and_remembers_migration_after_deletion() {
    use vault_desktop_store::client::ClientStore;

    let directory = TestDirectory::new();
    let store = ClientStore(directory.0.clone());
    let initial = store.read().unwrap();
    assert_eq!(initial.revision, 0);
    assert!(!initial.legacy_migrated);

    let imported = || {
        serde_json::from_value(serde_json::json!({
            "vaults": [{"id": "imported", "legacyWindows": true, "name": "local metadata"}],
            "records": [{"profile": "imported", "id": "encrypted-record"}],
            "outbox": [{"profile": "imported", "id": "encrypted-record", "revision": 1}]
        }))
        .unwrap()
    };

    assert!(store.write(0, imported()).unwrap());
    assert!(!store.write(0, initial.data).unwrap());
    assert!(store.read().unwrap().legacy_migrated);
    #[cfg(windows)]
    {
        let bytes = fs::read(directory.0.join("profiles.dat")).unwrap();
        assert!(bytes.starts_with(b"HIRZ-DPAPI-1\0"));
        assert!(
            !bytes
                .windows(b"local metadata".len())
                .any(|part| part == b"local metadata")
        );
    }
    let empty = || serde_json::from_str(r#"{"vaults":[],"records":[],"outbox":[]}"#).unwrap();
    assert!(store.write(1, empty()).unwrap());
    let deleted = store.read().unwrap();
    assert!(deleted.legacy_migrated);
    assert_eq!(deleted.revision, 2);
    assert!(matches!(
        store.write(2, imported()),
        Err(StoreError::AlreadyExists)
    ));
}

#[test]
fn legacy_backup_can_be_verified_without_replacing_the_original() {
    let directory = TestDirectory::new();
    let vault = DesktopVault::create(&directory.0, PASSWORD).unwrap();
    let path = directory.0.join("vault.json");
    let before = fs::read(&path).unwrap();
    drop(vault);
    let opened = DesktopVault::open(&directory.0, PASSWORD).unwrap();
    let portable = opened.verified_backup().unwrap();
    assert!(Vault::import_backup(PASSWORD, &portable).is_ok());
    assert_eq!(fs::read(path).unwrap(), before);
}

#[test]
fn hello_key_is_bound_to_its_profile_and_removed_with_enrollment() {
    use vault_desktop_store::client::ClientStore;

    let directory = TestDirectory::new();
    let store = ClientStore(directory.0.clone());
    let first = "00000000-0000-4000-8000-000000000001";
    let second = "00000000-0000-4000-8000-000000000002";
    let credential = "C".repeat(43);
    let initial = serde_json::from_value(serde_json::json!({
        "vaults": [{"id": first}, {"id": second}], "records": [], "outbox": []
    }))
    .unwrap();
    assert!(store.write(0, initial).unwrap());
    let key = [7; 32];
    let protected = store.protect_hello_key(first, &credential, &key).unwrap();
    #[cfg(windows)]
    {
        assert!(protected.starts_with(b"HIRZ-DPAPI-1\0"));
        assert!(!protected.windows(key.len()).any(|window| window == key));
    }
    let passkey = serde_json::json!({
        "method": "windows-consent", "credentialId": credential, "protected": protected
    });
    let registered = serde_json::from_value(serde_json::json!({
        "vaults": [{"id": first, "passkey": passkey}, {"id": second, "passkey": passkey}],
        "records": [], "outbox": []
    }))
    .unwrap();
    assert!(store.write(1, registered).unwrap());
    assert_eq!(*store.open_hello_key(first, &credential).unwrap(), key);
    assert!(store.open_hello_key(second, &credential).is_err());
    let removed = serde_json::from_value(serde_json::json!({
        "vaults": [{"id": first}], "records": [], "outbox": []
    }))
    .unwrap();
    assert!(store.write(2, removed).unwrap());
    assert!(store.open_hello_key(first, &credential).is_err());
}

#[test]
fn hello_v2_envelope_and_clear_hello_protected_preserve_legacy_dpapi_compat() {
    use vault_desktop_store::client::{ClientStore, HELLO_V2_MAGIC};

    let directory = TestDirectory::new();
    let store = ClientStore(directory.0.clone());
    let first = "00000000-0000-4000-8000-000000000001";
    let cred_a = "A".repeat(43);
    let cred_b = "B".repeat(43);
    let initial = serde_json::from_value(serde_json::json!({
        "vaults": [{"id": first}], "records": [], "outbox": []
    }))
    .unwrap();
    assert!(store.write(0, initial).unwrap());

    let envelope_json = br#"{"version":2,"provider":"ngc"}"#.to_vec();
    let sealed = store
        .seal_hello_v2(first, &cred_a, envelope_json.clone())
        .unwrap();
    assert!(sealed.starts_with(HELLO_V2_MAGIC));
    assert_eq!(
        store.open_hello_v2_envelope(&sealed).unwrap().as_slice(),
        envelope_json.as_slice()
    );
    assert!(store.open_hello_v2_envelope(b"HIRZ-DPAPI-1\0bad").is_err());

    let registered = serde_json::from_value(serde_json::json!({
        "vaults": [{
            "id": first,
            "passkey": {
                "method": "windows-consent",
                "credentialId": cred_a,
                "protected": sealed
            }
        }],
        "records": [], "outbox": []
    }))
    .unwrap();
    assert!(store.write(1, registered).unwrap());
    assert_eq!(store.read_hello_protected(first, &cred_a).unwrap(), sealed);

    // Clearing with mismatched credentialId must not touch the active passkey.
    assert_eq!(
        store.clear_hello_protected(first, Some(&cred_b)).unwrap(),
        None
    );
    assert!(store.read_hello_protected(first, &cred_a).is_ok());

    // Clearing with matching credentialId removes passkey.protected and is idempotent.
    assert_eq!(
        store.clear_hello_protected(first, Some(&cred_a)).unwrap(),
        Some(cred_a.clone())
    );
    assert!(store.read_hello_protected(first, &cred_a).is_err());
    assert_eq!(
        store.clear_hello_protected(first, Some(&cred_a)).unwrap(),
        Some(cred_a)
    );
}

#[test]
fn backup_directory_pins_are_persisted_outside_profiles_dat() {
    use vault_desktop_store::client::ClientStore;

    let store_dir = TestDirectory::new();
    let backup_dir = TestDirectory::new();
    let other_dir = TestDirectory::new();
    fs::create_dir_all(&backup_dir.0).unwrap();
    fs::create_dir_all(&other_dir.0).unwrap();

    let store = ClientStore(store_dir.0.clone());
    assert!(!store.is_backup_directory_pinned(&backup_dir.0).unwrap());
    store.pin_backup_directory(&backup_dir.0).unwrap();
    assert!(store.is_backup_directory_pinned(&backup_dir.0).unwrap());
    assert!(!store.is_backup_directory_pinned(&other_dir.0).unwrap());

    #[cfg(windows)]
    {
        let upper = PathBuf::from(backup_dir.0.to_string_lossy().to_uppercase());
        assert!(store.is_backup_directory_pinned(&upper).unwrap());
        let pins_bytes = fs::read(store_dir.0.join("backup-pins.dat")).unwrap();
        assert!(pins_bytes.starts_with(b"HIRZ-DPAPI-1\0"));
    }

    // profiles.dat schema remains intact and readable after pinning.
    let snapshot = store.read().unwrap();
    assert_eq!(snapshot.revision, 0);
}
