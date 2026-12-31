//! The file with the vaults of this device, for everything in this process that uses it.
//!
//! The file refuses a second reader. Commands run on several threads, so they take turns here. Without that, a
//! read of the page could make Windows Hello fail before its prompt, or the other way around.
//! Nobody may wait for the user while it is their turn: take a turn for each access, never around a prompt.
use serde::Serialize;
use serde_json::Value;
use std::{
    fs, io,
    os::windows::fs::MetadataExt,
    path::PathBuf,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::Duration,
};
use vault_desktop_store::{
    StoreError,
    client::{ClientData, ClientStore},
};

/// Another window of the app is a process of its own. Its turn is short.
const TRIES: u32 = 40;
const PAUSE: Duration = Duration::from_millis(25);

struct Inner {
    path: PathBuf,
    turn: Mutex<()>,
    /// Counts the changes made here, because the clock of the file system can stand still between two of them.
    changes: AtomicU64,
}

#[derive(Clone)]
pub struct SharedStore(Arc<Inner>);

/// What the page gets. `stamp` tells this state of the file from every other one.
#[derive(Debug, Serialize)]
pub struct StoreView {
    pub stamp: String,
    pub revision: u32,
    pub data: Value,
}

#[derive(Debug, Serialize)]
pub struct Saved {
    pub stamp: String,
    pub revision: u32,
}

impl SharedStore {
    pub fn new(path: PathBuf) -> Self {
        Self(Arc::new(Inner {
            path,
            turn: Mutex::new(()),
            changes: AtomicU64::new(0),
        }))
    }

    /// Runs one short access that does not change the vaults.
    pub fn with<T>(
        &self,
        access: impl Fn(&ClientStore) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let _turn = self.0.turn.lock().unwrap_or_else(PoisonError::into_inner);
        self.wait_for_others(access)
    }

    /// Runs one short access that may change the vaults.
    pub fn change<T>(
        &self,
        access: impl Fn(&ClientStore) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let _turn = self.0.turn.lock().unwrap_or_else(PoisonError::into_inner);
        self.0.changes.fetch_add(1, Ordering::SeqCst);
        self.wait_for_others(access)
    }

    /// The vaults, or nothing when the page already has this state. Without `whole` only the entries of the vaults
    /// come, without their records, which can be large.
    pub fn view(&self, known: Option<&str>, whole: bool) -> Result<Option<StoreView>, StoreError> {
        let turn = self.0.turn.lock().unwrap_or_else(PoisonError::into_inner);
        // The stamp comes first. If another process changes the file now, the next call sees another stamp.
        let stamp = self.stamp()?;
        if known == Some(stamp.as_str()) {
            return Ok(None);
        }
        let snapshot = self.wait_for_others(ClientStore::read)?;
        drop(turn);
        let mut data = serde_json::to_value(&snapshot.data)?;
        if !whole && let Some(tables) = data.as_object_mut() {
            tables.retain(|name, _| name == "vaults");
        }
        Ok(Some(StoreView {
            stamp,
            revision: snapshot.revision,
            data,
        }))
    }

    /// Saves the vaults, or returns nothing when they changed since `revision`. While another window has its turn
    /// this is `Busy` at once, because a refused write loses `data`. The page still has it and tries again.
    pub fn save(&self, revision: u32, data: ClientData) -> Result<Option<Saved>, StoreError> {
        let _turn = self.0.turn.lock().unwrap_or_else(PoisonError::into_inner);
        self.0.changes.fetch_add(1, Ordering::SeqCst);
        if !ClientStore(self.0.path.clone()).write(revision, data)? {
            return Ok(None);
        }
        Ok(Some(Saved {
            stamp: self.stamp()?,
            revision: revision + 1,
        }))
    }

    /// Waits for the access that has its turn. The app calls this before it ends, so a save is not cut off.
    pub fn finish(&self) {
        drop(self.0.turn.lock().unwrap_or_else(PoisonError::into_inner));
    }

    fn stamp(&self) -> Result<String, StoreError> {
        let (time, size) = match fs::metadata(self.0.path.join("profiles.dat")) {
            Ok(file) => (file.last_write_time(), file.file_size()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (0, 0),
            Err(error) => return Err(error.into()),
        };
        Ok(format!(
            "{time}-{size}-{}",
            self.0.changes.load(Ordering::SeqCst)
        ))
    }

    fn wait_for_others<T>(
        &self,
        access: impl Fn(&ClientStore) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let store = ClientStore(self.0.path.clone());
        for _ in 1..TRIES {
            match access(&store) {
                Err(StoreError::Busy) => thread::sleep(PAUSE),
                result => return result,
            }
        }
        access(&store)
    }
}

#[cfg(test)]
mod tests {
    use super::{SharedStore, StoreView};
    use serde_json::{Value, json};
    use std::{fs, path::PathBuf, sync::Barrier, thread};
    use vault_desktop_store::{StoreError, client::ClientData};

    const PROFILE: &str = "00000000-0000-4000-8000-000000000001";

    struct TempStore(PathBuf);

    impl TempStore {
        fn new(label: &str) -> (Self, SharedStore) {
            let path =
                std::env::temp_dir().join(format!("hirz-store-{label}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            (Self(path.clone()), SharedStore::new(path))
        }
    }

    impl Drop for TempStore {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn data(records: usize) -> ClientData {
        let records: Vec<Value> = (0..records)
            .map(|id| json!({ "profile": PROFILE, "id": id.to_string(), "envelope": "x".repeat(500) }))
            .collect();
        serde_json::from_value(
            json!({ "vaults": [{ "id": PROFILE }], "records": records, "outbox": [] }),
        )
        .unwrap()
    }

    fn all(store: &SharedStore) -> StoreView {
        store.view(None, true).unwrap().unwrap()
    }

    #[test]
    fn the_page_gets_a_state_only_once() {
        let (_folder, store) = TempStore::new("stamp");
        let empty = all(&store);
        assert_eq!(empty.revision, 0);
        let saved = store.save(0, data(2)).unwrap().unwrap();
        assert_eq!(saved.revision, 1);
        assert_ne!(saved.stamp, empty.stamp);
        assert!(store.view(Some(&saved.stamp), true).unwrap().is_none());
        let entries = store.view(Some(&empty.stamp), false).unwrap().unwrap();
        assert_eq!(entries.stamp, saved.stamp);
        assert_eq!(entries.data, json!({ "vaults": [{ "id": PROFILE }] }));
        assert_eq!(all(&store).data["records"].as_array().unwrap().len(), 2);

        // An older state is refused, and what another window saves is seen.
        assert!(store.save(0, data(1)).unwrap().is_none());
        let known = all(&store).stamp;
        let other = SharedStore::new(store.0.path.clone());
        other.save(1, data(3)).unwrap().unwrap();
        let changed = store.view(Some(&known), true).unwrap().unwrap();
        assert_eq!(
            (
                changed.revision,
                changed.data["records"].as_array().unwrap().len()
            ),
            (2, 3)
        );
    }

    #[test]
    fn a_change_made_here_always_has_a_new_stamp() {
        let (_folder, store) = TempStore::new("change");
        let known = store.save(0, data(0)).unwrap().unwrap().stamp;
        store
            .change(|file| file.clear_hello_protected(PROFILE, None))
            .unwrap();
        assert!(store.view(Some(&known), true).unwrap().is_some());
    }

    #[test]
    fn accesses_at_the_same_time_take_turns() {
        let (_folder, store) = TempStore::new("turns");
        store.save(0, data(3000)).unwrap().unwrap();
        let start = Barrier::new(8);
        thread::scope(|scope| {
            for reader in 0..8 {
                let (store, start) = (store.clone(), &start);
                scope.spawn(move || {
                    start.wait();
                    for _ in 0..5 {
                        if reader % 2 == 0 {
                            all(&store);
                        } else {
                            store
                                .with(|file| file.verify_hello_profile(PROFILE))
                                .unwrap();
                        }
                    }
                });
            }
        });
    }

    #[test]
    fn another_window_is_waited_for_but_a_write_is_handed_back() {
        let (_folder, store) = TempStore::new("window");
        store.save(0, data(0)).unwrap().unwrap();
        let lock = fs::OpenOptions::new()
            .write(true)
            .open(store.0.path.join("vault.lock"))
            .unwrap();
        lock.lock().unwrap();
        assert!(matches!(store.save(1, data(1)), Err(StoreError::Busy)));
        thread::scope(|scope| {
            let reading = scope.spawn(|| store.with(|file| file.verify_hello_profile(PROFILE)));
            thread::sleep(super::PAUSE * 4);
            assert!(!reading.is_finished());
            drop(lock);
            reading.join().unwrap().unwrap();
        });
    }
}
