use std::ops::RangeInclusive;

use argon2::{Algorithm, Argon2, Block, Params, Version};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chacha20poly1305::{KeyInit, Tag, XChaCha20Poly1305, XNonce, aead::AeadInOut};
use zeroize::Zeroizing;

use crate::{FORMAT_VERSION, Result, VaultError, wire::ID_BYTES};

pub(crate) const KEY_BYTES: usize = 32;
pub(crate) const SALT_BYTES: usize = 16;
pub(crate) const NONCE_BYTES: usize = 24;
pub(crate) const TAG_BYTES: usize = 16;
const ARGON_MEMORY_KIB: u32 = 64 * 1024;
const ARGON_ITERATIONS: u32 = 3;
const ARGON_LANES: u32 = 1;

pub(crate) type SecretKey = Box<Zeroizing<[u8; KEY_BYTES]>>;

pub(crate) fn randomize(buffer: &mut [u8]) -> Result<()> {
    getrandom::fill(buffer).map_err(|_| VaultError::RandomnessUnavailable)
}

pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    randomize(&mut bytes)?;
    Ok(bytes)
}

pub(crate) fn empty_key() -> SecretKey {
    Box::new(Zeroizing::new([0; KEY_BYTES]))
}

pub(crate) fn derive_key(password: &[u8], salt: &[u8; SALT_BYTES]) -> Result<SecretKey> {
    let params = Params::new(
        ARGON_MEMORY_KIB,
        ARGON_ITERATIONS,
        ARGON_LANES,
        Some(KEY_BYTES),
    )
    .map_err(|_| VaultError::Cryptography)?;
    let mut blocks = Zeroizing::new(Vec::new());
    blocks
        .try_reserve_exact(params.block_count())
        .map_err(|_| VaultError::InsufficientMemory)?;
    blocks.resize_with(params.block_count(), Block::default);
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = empty_key();
    // Passing our own memory lets zeroize wipe the Argon2 work area on every exit.
    argon2
        .hash_password_into_with_memory(password, salt, &mut key[..], blocks.as_mut_slice())
        .map_err(|_| VaultError::Cryptography)?;
    Ok(key)
}

pub(crate) fn associated_data(domain: &[u8], vault_id: &[u8; ID_BYTES], context: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(domain.len() + 4 + ID_BYTES + context.len());
    aad.extend_from_slice(domain);
    aad.extend_from_slice(&FORMAT_VERSION.to_be_bytes());
    aad.extend_from_slice(vault_id);
    aad.extend_from_slice(context);
    aad
}

pub(crate) fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn decode_fixed<const N: usize>(encoded: &str) -> Result<[u8; N]> {
    decode_ciphertext(encoded, N..=N)?
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)
}

pub(crate) fn decode_ciphertext(encoded: &str, size: RangeInclusive<usize>) -> Result<Vec<u8>> {
    if !(encoded_len(*size.start())..=encoded_len(*size.end())).contains(&encoded.len()) {
        return Err(VaultError::InvalidEncoding);
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| VaultError::InvalidEncoding)?;
    if !size.contains(&bytes.len()) {
        return Err(VaultError::InvalidEncoding);
    }
    Ok(bytes)
}

fn encoded_len(bytes: usize) -> usize {
    (bytes * 4).div_ceil(3)
}

// Callers supply a zeroizing buffer. Only encrypted bytes are copied out of it.
pub(crate) fn seal(key: &[u8; KEY_BYTES], aad: &[u8], body: &mut [u8]) -> Result<(String, String)> {
    let nonce = XNonce::from(random_bytes::<NONCE_BYTES>()?);
    let cipher = XChaCha20Poly1305::new_from_slice(key).map_err(|_| VaultError::Cryptography)?;
    let tag = cipher
        .encrypt_inout_detached(&nonce, aad, body.into())
        .map_err(|_| VaultError::Cryptography)?;
    let mut ciphertext = Vec::with_capacity(body.len() + TAG_BYTES);
    ciphertext.extend_from_slice(body);
    ciphertext.extend_from_slice(&tag);
    Ok((encode(&nonce), encode(&ciphertext)))
}

pub(crate) fn open(
    key: &[u8; KEY_BYTES],
    aad: &[u8],
    nonce: [u8; NONCE_BYTES],
    ciphertext: Vec<u8>,
) -> Result<Zeroizing<Vec<u8>>> {
    let mut body = Zeroizing::new(ciphertext);
    let tag_offset = body
        .len()
        .checked_sub(TAG_BYTES)
        .ok_or(VaultError::InvalidEncoding)?;
    let (message, tag) = body.split_at_mut(tag_offset);
    let tag: [u8; TAG_BYTES] = (&*tag)
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)?;
    let cipher = XChaCha20Poly1305::new_from_slice(key).map_err(|_| VaultError::Cryptography)?;
    cipher
        .decrypt_inout_detached(&XNonce::from(nonce), aad, message.into(), &Tag::from(tag))
        .map_err(|_| VaultError::AuthenticationFailed)?;
    body.truncate(tag_offset);
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::derive_key;

    #[test]
    fn argon2id_profile_matches_libsodium() {
        let salt = std::array::from_fn(|index| index as u8);
        let key = derive_key(b"interoperability fixture password", &salt).unwrap();
        let expected =
            hex::decode("ab461a9f4b96b4295ffde15ed1f0601e2a09e5e1f760de6e87610901e6416de3")
                .unwrap();
        assert_eq!(&key[..], expected);
    }
}
