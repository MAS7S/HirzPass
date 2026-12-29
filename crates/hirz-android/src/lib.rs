//! The JNI side of `app.hirz.vault.VaultCore`. All encryption is in `vault-core`, shared with the web app.
//!
//! Secrets arrive as byte arrays. Kotlin wipes its array, and the copy made here is wiped when it is dropped.

mod sessions;

use std::any::Any;

use jni::{
    Env, EnvUnowned,
    errors::ErrorPolicy,
    jni_sig, jni_str,
    objects::{JByteArray, JClass, JString},
    strings::JNIString,
    sys::jlong,
};
use sessions::{CoreError, Sessions};
use vault_core::{MAX_MASTER_PASSWORD_BYTES, MAX_RECORD_BYTES, Vault, VaultError};
use zeroize::Zeroizing;

static SESSIONS: Sessions = Sessions::new();

const DEVICE_SECRET_BYTES: usize = 32;
/// Room for the base64 text of the largest record, and for the few short fields around it.
const MAX_ENVELOPE_CHARS: usize = MAX_RECORD_BYTES * 3 / 2;
/// A header and the envelope of a key have about 250 characters, and an id has 32.
const MAX_KEY_CHARS: usize = 1024;
const MAX_ID_CHARS: usize = 64;

#[derive(Debug, thiserror::Error)]
enum BridgeError {
    #[error(transparent)]
    Core(#[from] CoreError),
    #[error(transparent)]
    Vault(#[from] VaultError),
    #[error("input length is out of range")]
    TooLong,
    #[error("the Java bridge failed")]
    Jni(#[from] jni::errors::Error),
}

type Result<T> = std::result::Result<T, BridgeError>;

/// Every failure reaches Kotlin as a `VaultCoreException`. Its text never holds vault data.
struct Throw;

impl<T: Default> ErrorPolicy<T, BridgeError> for Throw {
    type Captures<'unowned: 'native, 'native> = ();

    fn on_error<'unowned: 'native, 'native>(
        env: &mut Env<'unowned>,
        _: &mut (),
        error: BridgeError,
    ) -> jni::errors::Result<T> {
        throw(env, &error.to_string());
        Ok(T::default())
    }

    fn on_panic<'unowned: 'native, 'native>(
        env: &mut Env<'unowned>,
        _: &mut (),
        _: Box<dyn Any + Send + 'static>,
    ) -> jni::errors::Result<T> {
        throw(env, "the vault core failed");
        Ok(T::default())
    }
}

fn throw(env: &mut Env<'_>, message: &str) {
    if !env.exception_check() {
        // It always answers with an error, because an exception is then waiting for Java.
        let _ = env.throw_new(
            jni_str!("app/hirz/vault/VaultCoreException"),
            JNIString::from(message),
        );
    }
}

/// Both of these look at the length first, so a wrong input is refused before anything is copied.
fn secret(env: &Env<'_>, bytes: &JByteArray<'_>, max: usize) -> Result<Zeroizing<Vec<u8>>> {
    if bytes.len(env)? > max {
        return Err(BridgeError::TooLong);
    }
    Ok(Zeroizing::new(env.convert_byte_array(bytes)?))
}

fn text(env: &mut Env<'_>, value: &JString<'_>, max: usize) -> Result<String> {
    let length = env
        .call_method(value, jni_str!("length"), jni_sig!("()I"), &[])?
        .i()?;
    if usize::try_from(length).map_or(true, |length| length > max) {
        return Err(BridgeError::TooLong);
    }
    Ok(value.try_to_string(env)?)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_unlockWithPassword<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    password: JByteArray<'local>,
    header: JString<'local>,
) -> jlong {
    env.with_env(|env| -> Result<_> {
        let password = secret(env, &password, MAX_MASTER_PASSWORD_BYTES)?;
        let header = text(env, &header, MAX_KEY_CHARS)?;
        Ok(SESSIONS.unlock_with_password(&password, &header)?)
    })
    .resolve::<Throw>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_unlockWithDevice<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    device_secret: JByteArray<'local>,
    header: JString<'local>,
    envelope: JString<'local>,
) -> jlong {
    env.with_env(|env| -> Result<_> {
        let device_secret = secret(env, &device_secret, DEVICE_SECRET_BYTES)?;
        let header = text(env, &header, MAX_KEY_CHARS)?;
        let envelope = text(env, &envelope, MAX_KEY_CHARS)?;
        Ok(SESSIONS.unlock_with_device(&device_secret, &header, &envelope)?)
    })
    .resolve::<Throw>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_sealRecord<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
    id: JString<'local>,
    revision: jlong,
    payload: JByteArray<'local>,
) -> JString<'local> {
    env.with_env(|env| -> Result<_> {
        let payload = secret(env, &payload, MAX_RECORD_BYTES)?;
        let id = text(env, &id, MAX_ID_CHARS)?;
        let sealed = SESSIONS.seal_record(handle, &id, revision, &payload)?;
        Ok(env.new_string(sealed)?)
    })
    .resolve::<Throw>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_sealDeletion<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
    id: JString<'local>,
    revision: jlong,
) -> JString<'local> {
    env.with_env(|env| -> Result<_> {
        let id = text(env, &id, MAX_ID_CHARS)?;
        let sealed = SESSIONS.seal_deletion(handle, &id, revision)?;
        Ok(env.new_string(sealed)?)
    })
    .resolve::<Throw>()
}

/// Null means that the record is a deletion.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_openRecord<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
    id: JString<'local>,
    envelope: JString<'local>,
) -> JByteArray<'local> {
    env.with_env(|env| -> Result<_> {
        let id = text(env, &id, MAX_ID_CHARS)?;
        let envelope = text(env, &envelope, MAX_ENVELOPE_CHARS)?;
        match SESSIONS.open_record(handle, &id, &envelope)? {
            Some(payload) => Ok(env.byte_array_from_slice(&payload)?),
            None => Ok(JByteArray::default()),
        }
    })
    .resolve::<Throw>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_newRecordId<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
) -> JString<'local> {
    env.with_env(|env| -> Result<_> { Ok(env.new_string(Vault::new_record_id()?)?) })
        .resolve::<Throw>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_close<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
) {
    env.with_env(|_| -> Result<_> {
        SESSIONS.close(handle);
        Ok(())
    })
    .resolve::<Throw>()
}
