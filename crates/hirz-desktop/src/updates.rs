use std::{
    fs::OpenOptions,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use ed25519_dalek::{Signature, VerifyingKey};
use reqwest::{Url, blocking::Client};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use vault_core::Vault;

const MAX_INSTALLER: u64 = 64 * 1024 * 1024;
const MAX_MANIFEST: u64 = 16 * 1024;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: String,
    installer: String,
    sha256: String,
    signature: String,
}

pub fn enabled() -> bool {
    option_env!("HIRZ_WINDOWS_UPDATE_MANIFEST").is_some_and(|value| !value.is_empty())
        && option_env!("HIRZ_WINDOWS_UPDATE_PUBLIC_KEY").is_some_and(|value| !value.is_empty())
}

pub struct Update {
    pub version: String,
    path: PathBuf,
    sha256: String,
}

pub fn check(directory: &Path) -> Result<Option<Update>> {
    if !enabled() {
        return Ok(None);
    }
    let feed = Url::parse(option_env!("HIRZ_WINDOWS_UPDATE_MANIFEST").unwrap_or(""))?;
    let key = STANDARD.decode(option_env!("HIRZ_WINDOWS_UPDATE_PUBLIC_KEY").unwrap_or(""))?;
    let key = VerifyingKey::from_bytes(&key.try_into().map_err(|_| "invalid update key")?)?;
    if feed.scheme() != "https" || !feed.username().is_empty() || feed.password().is_some() {
        return Err("the update feed must use HTTPS".into());
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut document = Vec::new();
    client
        .get(feed.clone())
        .send()?
        .error_for_status()?
        .take(MAX_MANIFEST + 1)
        .read_to_end(&mut document)?;
    if document.len() as u64 > MAX_MANIFEST {
        return Err("update manifest is too large".into());
    }
    let manifest: Manifest = serde_json::from_slice(&document)?;
    let installer = validate(&manifest, &feed, &key)?;
    if version(&manifest.version)? <= version(env!("CARGO_PKG_VERSION"))? {
        return Ok(None);
    }

    let temporary = directory.join(format!("update-{}", Vault::new_record_id()?));
    std::fs::create_dir_all(directory)?;
    std::fs::create_dir(&temporary)?;
    let path = temporary.join("Hirz-Setup-x64.exe");
    let result = (|| -> Result<()> {
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        let mut input = client
            .get(installer)
            .send()?
            .error_for_status()?
            .take(MAX_INSTALLER + 1);
        let mut hasher = Sha256::new();
        let mut count = 0u64;
        let mut bytes = [0; 16 * 1024];
        loop {
            let size = input.read(&mut bytes)?;
            if size == 0 {
                break;
            }
            count += size as u64;
            if count > MAX_INSTALLER {
                return Err("update installer is too large".into());
            }
            hasher.update(&bytes[..size]);
            output.write_all(&bytes[..size])?;
        }
        if hex_digest(&hasher.finalize()) != manifest.sha256 {
            return Err("update installer failed verification".into());
        }
        output.sync_all()?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&temporary);
        return Err(error);
    }
    Ok(Some(Update {
        version: manifest.version,
        path,
        sha256: manifest.sha256,
    }))
}

fn validate(manifest: &Manifest, feed: &Url, key: &VerifyingKey) -> Result<Url> {
    version(&manifest.version)?;
    let url = Url::parse(&manifest.installer)?;
    if url.origin() != feed.origin()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !url.path().ends_with(".exe")
        || manifest.sha256.len() != 64
        || !manifest
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("invalid update metadata".into());
    }
    let message = format!(
        "hirz-windows-x64-v1\n{}\n{}\n{}\n",
        manifest.version, manifest.installer, manifest.sha256
    );
    let signature = Signature::from_slice(&STANDARD.decode(&manifest.signature)?)?;
    key.verify_strict(message.as_bytes(), &signature)?;
    Ok(url)
}

fn version(value: &str) -> Result<[u32; 3]> {
    let mut parts = value.split('.');
    let result = [
        parts.next().ok_or("invalid update version")?.parse()?,
        parts.next().ok_or("invalid update version")?.parse()?,
        parts.next().ok_or("invalid update version")?.parse()?,
    ];
    if parts.next().is_some() {
        return Err("invalid update version".into());
    }
    Ok(result)
}

fn hex_digest(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut result = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(result, "{byte:02x}");
    }
    result
}

pub fn run_verified(update: &Update) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt as _;
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&update.path)?;
    let mut digest = Sha256::new();
    let mut reader = (&mut file).take(MAX_INSTALLER + 1);
    let mut buffer = [0; 16 * 1024];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    if hex_digest(&digest.finalize()) != update.sha256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "update installer failed verification",
        ));
    }
    std::process::Command::new(&update.path).spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn signed_update_rejects_changed_metadata_and_cross_origin() {
        let key = SigningKey::from_bytes(&[42; 32]);
        let feed = Url::parse("https://updates.example/hirz.json").unwrap();
        let mut manifest = Manifest {
            version: "0.2.0".into(),
            installer: "https://updates.example/Hirz.exe".into(),
            sha256: "a".repeat(64),
            signature: String::new(),
        };
        let message = format!(
            "hirz-windows-x64-v1\n{}\n{}\n{}\n",
            manifest.version, manifest.installer, manifest.sha256
        );
        manifest.signature = STANDARD.encode(key.sign(message.as_bytes()).to_bytes());
        assert!(validate(&manifest, &feed, &key.verifying_key()).is_ok());
        manifest.version = "0.2.1".into();
        assert!(validate(&manifest, &feed, &key.verifying_key()).is_err());
        assert!(
            validate(
                &manifest,
                &Url::parse("https://other.example/hirz.json").unwrap(),
                &key.verifying_key()
            )
            .is_err()
        );
    }
}
