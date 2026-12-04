use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use vault_core::{
    Backup, BackupRecord, MAX_MASTER_PASSWORD_BYTES, MAX_RECORD_BYTES, PasswordOptions,
    RecordPayload, Vault, VaultError, VaultHeader, generate_password,
};

const PASSWORD: &[u8] = "\u{639}\u{628}\u{627}\u{631}\u{629} \u{627}\u{62e}\u{62a}\u{628}\u{627}\u{631} \u{637}\u{648}\u{64a}\u{644}\u{629} \u{645}\u{639} \u{646}\u{62c}\u{648}\u{645} \u{641}\u{64a} \u{627}\u{644}\u{644}\u{64a}\u{644}".as_bytes();
const ACCOUNT: &[u8] = br#"{"title":"Test account","username":"fixture","password":"test-secret"}"#;

#[test]
fn reopens_serialized_header_and_enforces_lock() {
    let mut vault = Vault::create(PASSWORD).unwrap();
    let header_json = serde_json::to_string(vault.header()).unwrap();
    let id = Vault::new_record_id().unwrap();
    let sealed = vault.seal_record(&id, 1, ACCOUNT).unwrap();
    assert!(
        !serde_json::to_string(&sealed)
            .unwrap()
            .contains("test-secret")
    );
    vault.lock();
    vault.lock();
    assert!(!vault.is_unlocked());
    assert!(matches!(
        vault.open_record(&id, &sealed),
        Err(VaultError::Locked)
    ));
    assert_eq!(vault.seal_deletion(&id, 2), Err(VaultError::Locked));
    assert_eq!(vault.export_backup(Vec::new()), Err(VaultError::Locked));

    let header: VaultHeader = serde_json::from_str(&header_json).unwrap();
    let reopened = Vault::unlock(PASSWORD, header.clone()).unwrap();
    assert!(reopened.is_unlocked());
    let RecordPayload::Active(opened) = reopened.open_record(&id, &sealed).unwrap() else {
        panic!("expected active record");
    };
    assert_eq!(&opened[..], ACCOUNT);
    assert!(matches!(
        Vault::unlock(b"other long password", header),
        Err(VaultError::AuthenticationFailed)
    ));
}

#[test]
fn rejects_relocated_and_tampered_records() {
    let vault = Vault::create(PASSWORD).unwrap();
    let other_vault = Vault::create(PASSWORD).unwrap();
    assert_ne!(vault.header().vault_id, other_vault.header().vault_id);
    assert_ne!(vault.header().salt, other_vault.header().salt);

    let id = Vault::new_record_id().unwrap();
    let sealed = vault.seal_record(&id, 1, ACCOUNT).unwrap();
    let sealed_again = vault.seal_record(&id, 1, ACCOUNT).unwrap();
    assert_ne!(sealed.nonce, sealed_again.nonce);
    assert_ne!(sealed.ciphertext, sealed_again.ciphertext);
    assert_eq!(URL_SAFE_NO_PAD.decode(&sealed.nonce).unwrap().len(), 24);

    let other_id = Vault::new_record_id().unwrap();
    assert!(matches!(
        vault.open_record(&other_id, &sealed),
        Err(VaultError::AuthenticationFailed)
    ));
    assert!(matches!(
        other_vault.open_record(&id, &sealed),
        Err(VaultError::AuthenticationFailed)
    ));

    let mut tampered = sealed.clone();
    tampered.revision = 2;
    assert!(matches!(
        vault.open_record(&id, &tampered),
        Err(VaultError::AuthenticationFailed)
    ));
    tampered.revision = sealed.revision;
    tampered.nonce = sealed_again.nonce;
    assert!(matches!(
        vault.open_record(&id, &tampered),
        Err(VaultError::AuthenticationFailed)
    ));
    tampered.nonce = sealed.nonce;
    let mut ciphertext = URL_SAFE_NO_PAD.decode(&tampered.ciphertext).unwrap();
    ciphertext[0] ^= 1;
    tampered.ciphertext = URL_SAFE_NO_PAD.encode(ciphertext);
    assert!(matches!(
        vault.open_record(&id, &tampered),
        Err(VaultError::AuthenticationFailed)
    ));
}

#[test]
fn rejects_tampered_header_and_unknown_format() {
    let vault = Vault::create(PASSWORD).unwrap();
    let mut header = vault.header().clone();
    header.version = 2;
    assert!(matches!(
        Vault::unlock(PASSWORD, header.clone()),
        Err(VaultError::UnsupportedVersion(2))
    ));
    header.version = vault.header().version;
    header.salt.push('=');
    assert!(matches!(
        Vault::unlock(PASSWORD, header),
        Err(VaultError::InvalidEncoding)
    ));

    let mut header = vault.header().clone();
    header.vault_id = Vault::new_record_id().unwrap();
    assert!(matches!(
        Vault::unlock(PASSWORD, header),
        Err(VaultError::AuthenticationFailed)
    ));
}

#[test]
fn handles_tombstones_and_record_size_bounds() {
    let vault = Vault::create(PASSWORD).unwrap();
    let id = Vault::new_record_id().unwrap();
    let removed = vault.seal_deletion(&id, 2).unwrap();
    assert_eq!(
        URL_SAFE_NO_PAD.decode(&removed.ciphertext).unwrap().len(),
        17
    );
    assert!(matches!(
        vault.open_record(&id, &removed).unwrap(),
        RecordPayload::Deleted
    ));

    let payload = vec![b'x'; MAX_RECORD_BYTES];
    let sealed = vault.seal_record(&id, u32::MAX, &payload).unwrap();
    assert_eq!(
        URL_SAFE_NO_PAD.decode(&sealed.ciphertext).unwrap().len(),
        32785
    );
    let RecordPayload::Active(opened) = vault.open_record(&id, &sealed).unwrap() else {
        panic!("expected active record");
    };
    assert_eq!(&opened[..], payload);
    assert!(
        vault
            .seal_record(&id, 1, &vec![0; MAX_RECORD_BYTES + 1])
            .is_err()
    );
    assert!(vault.seal_record(&id, 1, b"").is_err());
    assert!(vault.seal_record(&id, 0, b"invalid revision").is_err());
    assert!(vault.seal_record("bad-id", 1, ACCOUNT).is_err());
}

#[test]
fn restores_a_complete_authenticated_json_backup() {
    let vault = Vault::create(PASSWORD).unwrap();
    let active_id = Vault::new_record_id().unwrap();
    let deleted_id = Vault::new_record_id().unwrap();
    let records = vec![
        BackupRecord {
            envelope: vault.seal_record(&active_id, 1, ACCOUNT).unwrap(),
            id: active_id,
        },
        BackupRecord {
            envelope: vault.seal_deletion(&deleted_id, 2).unwrap(),
            id: deleted_id,
        },
    ];

    let backup = vault.export_backup(records.clone()).unwrap();
    let json = serde_json::to_string(&backup).unwrap();
    assert!(!json.contains("test-secret"));
    let restored: Backup = serde_json::from_str(&json).unwrap();
    let restored_vault = Vault::import_backup(PASSWORD, &restored).unwrap();
    assert_eq!(restored_vault.header(), vault.header());
    assert_eq!(restored.records, records);

    let mut incomplete = restored.clone();
    incomplete.records.pop();
    assert!(matches!(
        Vault::import_backup(PASSWORD, &incomplete),
        Err(VaultError::AuthenticationFailed)
    ));
    let mut reordered = restored;
    reordered.records.reverse();
    assert!(matches!(
        Vault::import_backup(PASSWORD, &reordered),
        Err(VaultError::AuthenticationFailed)
    ));
    assert!(
        vault
            .export_backup(vec![records[0].clone(), records[0].clone()])
            .is_err()
    );
    let empty = vault.export_backup(Vec::new()).unwrap();
    assert!(Vault::import_backup(PASSWORD, &empty).is_ok());
}

#[test]
fn validates_master_password_as_exact_utf8() {
    assert!(matches!(
        Vault::create(b"too short"),
        Err(VaultError::InvalidInput(_))
    ));
    assert!(matches!(
        Vault::create(&[0xff; 16]),
        Err(VaultError::InvalidInput(_))
    ));
    assert!(matches!(
        Vault::create(&[b'a'; MAX_MASTER_PASSWORD_BYTES + 1]),
        Err(VaultError::InvalidInput(_))
    ));
}

#[test]
fn generated_passwords_cover_every_selected_class() {
    let options = PasswordOptions {
        length: 8,
        ..PasswordOptions::default()
    };
    for _ in 0..64 {
        let output = generate_password(&options).unwrap();
        assert_eq!(output.len(), 8);
        assert!(output.iter().any(u8::is_ascii_uppercase));
        assert!(output.iter().any(u8::is_ascii_lowercase));
        assert!(output.iter().any(u8::is_ascii_digit));
        assert!(output.iter().any(u8::is_ascii_punctuation));
    }

    let mut options = PasswordOptions {
        length: 256,
        uppercase: false,
        lowercase: false,
        digits: true,
        symbols: false,
    };
    assert!(
        generate_password(&options)
            .unwrap()
            .iter()
            .all(u8::is_ascii_digit)
    );
    options.digits = false;
    assert!(generate_password(&options).is_err());
    options.digits = true;
    options.length = 257;
    assert!(generate_password(&options).is_err());
}

#[test]
fn passkey_wrapper_opens_records_and_authenticates_the_original_header() {
    let vault = Vault::create(PASSWORD).unwrap();
    let prf = [7; 32];
    let wrapper = vault.wrap_for_passkey(&prf).unwrap();
    let second = vault.wrap_for_passkey(&prf).unwrap();
    assert_ne!(wrapper.nonce, second.nonce);
    let header = vault.header().clone();
    let id = Vault::new_record_id().unwrap();
    let record = vault.seal_record(&id, 1, ACCOUNT).unwrap();
    let reopened = Vault::unlock_with_passkey(&prf, header.clone(), wrapper.clone()).unwrap();
    let RecordPayload::Active(opened) = reopened.open_record(&id, &record).unwrap() else {
        panic!("expected active record");
    };
    assert_eq!(&opened[..], ACCOUNT);
    assert!(matches!(
        Vault::unlock_with_passkey(&[8; 32], header.clone(), wrapper.clone()),
        Err(VaultError::AuthenticationFailed)
    ));
    let mut replaced = header;
    let mut bytes = URL_SAFE_NO_PAD.decode(&replaced.ciphertext).unwrap();
    bytes[0] ^= 1;
    replaced.ciphertext = URL_SAFE_NO_PAD.encode(bytes);
    assert!(matches!(
        Vault::unlock_with_passkey(&prf, replaced, wrapper),
        Err(VaultError::AuthenticationFailed)
    ));
}

#[test]
fn password_change_rewraps_the_same_records_with_fresh_salt_and_nonce() {
    let vault = Vault::create(PASSWORD).unwrap();
    let id = Vault::new_record_id().unwrap();
    let record = vault.seal_record(&id, 1, ACCOUNT).unwrap();
    let replacement = b"Replacement vault password";
    let header = vault.rewrap_master_password(replacement).unwrap();
    assert_eq!(header.vault_id, vault.header().vault_id);
    assert_ne!(header.salt, vault.header().salt);
    assert_ne!(header.nonce, vault.header().nonce);
    assert!(matches!(
        Vault::unlock(PASSWORD, header.clone()),
        Err(VaultError::AuthenticationFailed)
    ));
    let reopened = Vault::unlock(replacement, header).unwrap();
    let RecordPayload::Active(plaintext) = reopened.open_record(&id, &record).unwrap() else {
        panic!("expected active vault record");
    };
    assert_eq!(&plaintext[..], ACCOUNT);
}
