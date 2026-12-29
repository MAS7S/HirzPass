//! The functions that `VaultCoreNative` in `VaultCore.kt` calls by name. Each one only checks and copies its input, and
//! hands it to `Sessions`.
//!
//! `_owner` is the `VaultCore` of the handle. Java keeps every argument until the call returns, so a vault that nobody
//! else holds is not cleaned up, and closed, in the middle of its own call.

use jni::{
    EnvUnowned,
    objects::{JByteArray, JClass, JObject, JString},
    sys::jlong,
};
use vault_core::{MAX_MASTER_PASSWORD_BYTES, MAX_RECORD_BYTES, Vault};

use crate::{
    DEVICE_SECRET_BYTES, MAX_ENVELOPE_CHARS, MAX_ID_CHARS, MAX_KEY_CHARS, Result, SESSIONS, Throw,
    secret, text,
};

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
    _owner: JObject<'local>,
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
    _owner: JObject<'local>,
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
    _owner: JObject<'local>,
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

/// Wipes the key of every open vault, and of every vault that is being unlocked right now.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_hirz_vault_VaultCoreNative_closeAll<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
) {
    env.with_env(|_| -> Result<_> {
        SESSIONS.close_all();
        Ok(())
    })
    .resolve::<Throw>()
}
