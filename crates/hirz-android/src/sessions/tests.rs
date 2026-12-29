use std::{
    sync::{
        Barrier,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use vault_core::{MAX_RECORD_BYTES, VaultHeader};

use super::*;

/// Sealed by the browser WASM. See tests/fixtures/native-core-web.mjs.
const FIXTURE: &str = include_str!("../../../../tests/fixtures/native-core-web.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebVault {
    password: String,
    header: String,
    device_secret: Option<String>,
    device_envelope: Option<String>,
    records: Vec<WebRecord>,
    refused: Vec<WebRecord>,
}

#[derive(Deserialize)]
struct WebRecord {
    name: String,
    id: String,
    envelope: String,
    text: Option<String>,
    bytes: Option<String>,
}

impl WebRecord {
    fn expected(&self) -> Option<Vec<u8>> {
        match &self.bytes {
            Some(bytes) => Some(URL_SAFE_NO_PAD.decode(bytes).unwrap()),
            None => self.text.clone().map(String::into_bytes),
        }
    }
}

fn web_vaults() -> Vec<WebVault> {
    serde_json::from_str(FIXTURE).unwrap()
}

fn open(sessions: &Sessions, handle: i64, id: &str, envelope: &str) -> Option<Vec<u8>> {
    sessions
        .open_record(handle, id, envelope)
        .unwrap()
        .map(|payload| payload.to_vec())
}

fn handles(sessions: &Sessions, vault: &WebVault) -> Vec<i64> {
    let mut handles = vec![
        sessions
            .unlock_with_password(vault.password.as_bytes(), &vault.header)
            .unwrap(),
    ];
    if let (Some(secret), Some(envelope)) = (&vault.device_secret, &vault.device_envelope) {
        let secret = URL_SAFE_NO_PAD.decode(secret).unwrap();
        handles.push(
            sessions
                .unlock_with_device(&secret, &vault.header, envelope)
                .unwrap(),
        );
    }
    handles
}

fn places(sessions: &Sessions) -> usize {
    let state = sessions.lock();
    state.vaults.len() + state.unlocking
}

#[test]
fn opens_and_seals_the_records_of_the_web_app() {
    let sessions = Sessions::new();
    let vaults = web_vaults();
    assert_eq!(vaults.len(), 2);
    assert!(!vaults[0].refused.is_empty());
    for vault in &vaults {
        assert!(!vault.records.is_empty());
        let header: VaultHeader = serde_json::from_str(&vault.header).unwrap();
        assert_eq!(serde_json::to_string(&header).unwrap(), vault.header);
        for handle in handles(&sessions, vault) {
            for record in &vault.records {
                let expected = record.expected();
                let opened = open(&sessions, handle, &record.id, &record.envelope);
                assert!(opened == expected, "{}", record.name);

                let envelope: RecordEnvelope = serde_json::from_str(&record.envelope).unwrap();
                let revision = i64::from(envelope.revision);
                let sealed = match &expected {
                    Some(payload) => sessions.seal_record(handle, &record.id, revision, payload),
                    None => sessions.seal_deletion(handle, &record.id, revision),
                }
                .unwrap();
                assert_ne!(sealed, record.envelope);
                assert_eq!(sealed.len(), record.envelope.len(), "{}", record.name);
                assert!(open(&sessions, handle, &record.id, &sealed) == expected);
            }
            for record in &vault.refused {
                let opened = sessions.open_record(handle, &record.id, &record.envelope);
                assert!(opened.is_err(), "{}", record.name);
            }
        }
    }
}

#[test]
fn refuses_a_wrong_key_and_values_out_of_range() {
    let sessions = Sessions::new();
    let vault = &web_vaults()[0];
    let failed = Err(CoreError::Vault(VaultError::AuthenticationFailed));
    assert_eq!(
        sessions.unlock_with_password(b"another long password", &vault.header),
        failed
    );
    let envelope = vault.device_envelope.as_deref().unwrap();
    assert_eq!(
        sessions.unlock_with_device(&[8; 32], &vault.header, envelope),
        failed
    );
    assert!(
        sessions
            .unlock_with_device(&[7; 31], &vault.header, envelope)
            .is_err()
    );
    assert_eq!(
        sessions.unlock_with_password(vault.password.as_bytes(), "{}"),
        Err(CoreError::InvalidJson)
    );
    assert_eq!(places(&sessions), 0, "a failed unlock keeps nothing");

    let handle = handles(&sessions, vault)[0];
    let id = Vault::new_record_id().unwrap();
    for size in [0, MAX_RECORD_BYTES + 1] {
        assert!(
            sessions
                .seal_record(handle, &id, 1, &vec![b'x'; size])
                .is_err()
        );
    }
    for revision in [i64::MIN, -1, 0, 1 << 32, i64::MAX] {
        assert!(sessions.seal_record(handle, &id, revision, b"x").is_err());
        assert!(sessions.seal_deletion(handle, &id, revision).is_err());
    }
}

#[test]
fn the_number_of_open_vaults_is_limited() {
    let sessions = Sessions::new();
    let vault = &web_vaults()[0];
    let secret = URL_SAFE_NO_PAD
        .decode(vault.device_secret.as_deref().unwrap())
        .unwrap();
    let unlock = || {
        sessions.unlock_with_device(
            &secret,
            &vault.header,
            vault.device_envelope.as_deref().unwrap(),
        )
    };
    let handles: Vec<i64> = (0..MAX_SESSIONS).map(|_| unlock().unwrap()).collect();
    assert_eq!(unlock(), Err(CoreError::TooManySessions));
    sessions.close(handles[0]);
    let next = unlock().unwrap();
    assert!(!handles.contains(&next));
    let record = &vault.records[0];
    for handle in handles[1..].iter().chain([&next]) {
        assert!(open(&sessions, *handle, &record.id, &record.envelope) == record.expected());
    }
}

#[test]
fn a_closed_handle_opens_nothing_and_leaves_other_vaults_open() {
    let sessions = Sessions::new();
    let vault = &web_vaults()[0];
    let [closed, kept] = handles(&sessions, vault)[..] else {
        panic!("expected two sessions");
    };
    assert!(closed != kept && closed != 0 && kept != 0);
    let key = Arc::downgrade(&sessions.vault(closed).unwrap());
    sessions.close(closed);
    sessions.close(closed);
    assert!(key.upgrade().is_none(), "the vault and its key are gone");

    let record = &vault.records[0];
    let locked = CoreError::Vault(VaultError::Locked);
    for handle in [closed, 0] {
        assert_eq!(
            sessions
                .open_record(handle, &record.id, &record.envelope)
                .err(),
            Some(CoreError::Vault(VaultError::Locked))
        );
        assert_eq!(
            sessions.seal_record(handle, &record.id, 1, b"x"),
            Err(CoreError::Vault(VaultError::Locked))
        );
    }
    assert_eq!(sessions.seal_deletion(closed, &record.id, 1), Err(locked));
    assert!(open(&sessions, kept, &record.id, &record.envelope) == record.expected());
}

#[test]
fn a_full_house_is_refused_before_the_slow_unlock() {
    let sessions = Sessions::new();
    let mut held: Vec<_> = (0..MAX_SESSIONS)
        .map(|_| sessions.reserve().unwrap())
        .collect();
    let refused = sessions.open(|| panic!("the key derivation started"));
    assert_eq!(refused, Err(CoreError::TooManySessions));
    held.pop();
    let vault = &web_vaults()[0];
    let handle = sessions
        .unlock_with_password(vault.password.as_bytes(), &vault.header)
        .unwrap();
    assert!(sessions.vault(handle).is_ok());
    drop(held);
    assert_eq!(places(&sessions), 1);
}

#[test]
fn a_panic_while_unlocking_frees_the_place() {
    let sessions = Sessions::new();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        sessions.open(|| panic!("made up"))
    }));
    assert!(result.is_err());
    assert_eq!(places(&sessions), 0);
    let handle = handles(&sessions, &web_vaults()[0])[0];
    assert!(sessions.vault(handle).is_ok());
}

#[test]
fn closing_all_wipes_open_vaults_and_stops_an_unlock_under_way() {
    let sessions = Sessions::new();
    let vault = &web_vaults()[0];
    let opened = handles(&sessions, vault);
    let keys: Vec<_> = opened
        .iter()
        .map(|handle| Arc::downgrade(&sessions.vault(*handle).unwrap()))
        .collect();
    let mut late = None;
    let refused = sessions.open(|| {
        let slow = Vault::unlock(vault.password.as_bytes(), parse(&vault.header)?)?;
        sessions.close_all();
        // Another vault may open before the slow one is done.
        late = Some(handles(&sessions, vault)[0]);
        Ok(slow)
    });
    assert_eq!(refused, Err(CoreError::Vault(VaultError::Locked)));
    assert!(keys.iter().all(|key| key.upgrade().is_none()));
    assert!(sessions.vault(late.unwrap()).is_ok());
    sessions.close_all();
    sessions.close_all();
    assert_eq!(places(&sessions), 0);
}

/// The unlocks that `close_all` stopped still use their time and memory, so they still count.
#[test]
fn unlocks_under_way_count_until_they_end_also_after_closing_all() {
    let sessions = Sessions::new();
    let vault = &web_vaults()[0];
    let started = Barrier::new(MAX_SESSIONS + 1);
    let end = Barrier::new(MAX_SESSIONS + 1);
    let slow = || {
        sessions.open(|| {
            started.wait();
            end.wait();
            Ok(Vault::unlock(
                vault.password.as_bytes(),
                parse(&vault.header)?,
            )?)
        })
    };
    let refused = || sessions.open(|| Err(CoreError::InvalidJson));
    std::thread::scope(|scope| {
        let threads: Vec<_> = (0..MAX_SESSIONS).map(|_| scope.spawn(slow)).collect();
        started.wait();
        let full = refused();
        sessions.close_all();
        let after = refused();
        // The threads end before anything is checked, or a failure would wait for them forever.
        end.wait();
        for thread in threads {
            assert_eq!(
                thread.join().unwrap(),
                Err(CoreError::Vault(VaultError::Locked))
            );
        }
        assert_eq!(full, Err(CoreError::TooManySessions));
        assert_eq!(after, Err(CoreError::TooManySessions));
    });
    assert_eq!(places(&sessions), 0);
    let handle = handles(&sessions, vault)[0];
    assert!(sessions.vault(handle).is_ok());
}

#[test]
fn unlocks_at_the_same_time_stop_at_the_limit() {
    let sessions = Sessions::new();
    let vault = &web_vaults()[0];
    let (started, refused) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let unlock = || {
        let result = sessions.open(|| {
            started.fetch_add(1, Ordering::SeqCst);
            // Stays at work until every other thread has its answer. The limit of time only ends a failed test.
            let deadline = Instant::now() + Duration::from_secs(20);
            while refused.load(Ordering::SeqCst) < MAX_SESSIONS && Instant::now() < deadline {
                std::thread::yield_now();
            }
            Ok(Vault::unlock(
                vault.password.as_bytes(),
                parse(&vault.header)?,
            )?)
        });
        if result == Err(CoreError::TooManySessions) {
            refused.fetch_add(1, Ordering::SeqCst);
        }
        result
    };
    let results: Vec<_> = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..2 * MAX_SESSIONS).map(|_| scope.spawn(unlock)).collect();
        threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect()
    });
    assert_eq!(started.into_inner(), MAX_SESSIONS);
    assert_eq!(refused.into_inner(), MAX_SESSIONS);
    let opened: Vec<_> = results.into_iter().flatten().collect();
    assert_eq!(opened.len(), MAX_SESSIONS);
    assert!(opened.iter().all(|handle| sessions.vault(*handle).is_ok()));
    assert_eq!(places(&sessions), MAX_SESSIONS);
}
