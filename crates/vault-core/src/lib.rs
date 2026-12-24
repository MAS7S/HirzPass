#![forbid(unsafe_code)]

#[cfg(all(target_arch = "wasm32", target_feature = "atomics"))]
compile_error!("vault-core requires unshared WebAssembly memory for direct entropy writes");

mod backup;
mod crypto;
mod password;
pub mod passkey_credential;
mod recovery;
mod vault;
mod webauthn;
pub use webauthn::{PasskeyAssertion, PasskeyRegistration};
mod wire;

pub use password::{MAX_GENERATED_PASSWORD_LENGTH, PasswordOptions, generate_password};
pub use vault::{MAX_MASTER_PASSWORD_BYTES, MIN_MASTER_PASSWORD_CHARS, RecordPayload, Vault};
pub use wire::{
    Backup, BackupRecord, FORMAT_VERSION, MAX_RECORD_BYTES, PasskeyEnvelope, RecordEnvelope,
    RecoveryEnvelope, VaultHeader,
};

pub type Result<T> = std::result::Result<T, VaultError>;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum VaultError {
    #[error("vault is locked")]
    Locked,
    #[error("unsupported format version {0}")]
    UnsupportedVersion(u32),
    #[error("invalid input: {0}")]
    InvalidInput(&'static str),
    #[error("invalid or noncanonical encoding")]
    InvalidEncoding,
    #[error("vault authentication failed")]
    AuthenticationFailed,
    #[error("secure randomness is unavailable")]
    RandomnessUnavailable,
    #[error("insufficient memory for Argon2id")]
    InsufficientMemory,
    #[error("cryptographic operation failed")]
    Cryptography,
}
