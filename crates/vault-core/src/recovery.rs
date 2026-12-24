use zeroize::Zeroizing;

use crate::crypto::{
    KEY_BYTES, NONCE_BYTES, SALT_BYTES, SecretKey, TAG_BYTES, associated_data, decode_ciphertext,
    decode_fixed, derive_key, empty_key, encode, open, random_bytes, randomize, seal,
};
use crate::wire::ID_BYTES;
use crate::{RecoveryEnvelope, Result, VaultError};

/// Wrappers for the original 64-digit codes, which are the wrapping key itself.
const HEX_VERSION: u32 = 1;
const HEX_DOMAIN: &[u8] = b"password-vault/recovery";
/// Wrappers for grouped codes, whose key is derived with Argon2id and a random salt.
const GROUPED_VERSION: u32 = 2;
const GROUPED_DOMAIN: &[u8] = b"password-vault/recovery-code";

/// 32 symbols without 0, O, 1 or I, so every random byte maps to one without bias.
const ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_CHARS: usize = 24;
const GROUP_CHARS: usize = 4;

/// Binds a grouped wrapper to its vault, its own version and its salt, so none can be exchanged.
fn grouped_data(id: &[u8; ID_BYTES], salt: &[u8; SALT_BYTES]) -> Vec<u8> {
    let mut context = [0; 4 + SALT_BYTES];
    context[..4].copy_from_slice(&GROUPED_VERSION.to_be_bytes());
    context[4..].copy_from_slice(salt);
    associated_data(GROUPED_DOMAIN, id, &context)
}

/// Creates a 120-bit code and wraps the data key with the key derived from it.
pub(crate) fn issue(
    id: &[u8; ID_BYTES],
    data_key: &[u8; KEY_BYTES],
) -> Result<(Zeroizing<String>, RecoveryEnvelope)> {
    let mut symbols = Zeroizing::new([0; CODE_CHARS]);
    randomize(&mut symbols[..])?;
    for symbol in symbols.iter_mut() {
        *symbol = ALPHABET[usize::from(*symbol) % ALPHABET.len()];
    }

    let salt = random_bytes::<SALT_BYTES>()?;
    let key = derive_key(&symbols[..], &salt)?;
    let mut body = empty_key();
    body.copy_from_slice(data_key);
    let aad = grouped_data(id, &salt);
    let (nonce, ciphertext) = seal(&key, &aad, &mut body[..])?;

    // Reserve the full length so the secret is never left behind by a reallocation.
    let mut code = Zeroizing::new(String::with_capacity(CODE_CHARS + CODE_CHARS / GROUP_CHARS));
    for (index, symbol) in symbols.iter().enumerate() {
        if index != 0 && index % GROUP_CHARS == 0 {
            code.push('-');
        }
        code.push(char::from(*symbol));
    }
    Ok((
        code,
        RecoveryEnvelope {
            version: GROUPED_VERSION,
            salt: Some(encode(&salt)),
            nonce,
            ciphertext,
        },
    ))
}

/// Opens the data key. The wrapper's version decides which kind of code it accepts.
pub(crate) fn unwrap(
    code: &str,
    id: &[u8; ID_BYTES],
    envelope: &RecoveryEnvelope,
) -> Result<SecretKey> {
    let nonce = decode_fixed::<NONCE_BYTES>(&envelope.nonce)?;
    let size = KEY_BYTES + TAG_BYTES;
    let ciphertext = decode_ciphertext(&envelope.ciphertext, size..=size)?;
    let symbols = normalize(code);
    let (key, aad) = match (envelope.version, envelope.salt.as_deref()) {
        (HEX_VERSION, None) => {
            let mut key = empty_key();
            hex::decode_to_slice(symbols.as_slice(), &mut key[..])
                .map_err(|_| VaultError::AuthenticationFailed)?;
            (key, associated_data(HEX_DOMAIN, id, &[]))
        }
        (GROUPED_VERSION, Some(salt)) => {
            let salt = decode_fixed::<SALT_BYTES>(salt)?;
            if symbols.len() != CODE_CHARS || !symbols.iter().all(|byte| ALPHABET.contains(byte)) {
                return Err(VaultError::AuthenticationFailed);
            }
            (derive_key(&symbols, &salt)?, grouped_data(id, &salt))
        }
        (HEX_VERSION | GROUPED_VERSION, _) => return Err(VaultError::InvalidEncoding),
        (version, _) => return Err(VaultError::UnsupportedVersion(version)),
    };
    let opened = open(&key, &aad, nonce, ciphertext)?;
    let mut data_key = empty_key();
    data_key.copy_from_slice(&opened);
    Ok(data_key)
}

/// Drops separators and letter case, which carry no secret information.
fn normalize(code: &str) -> Zeroizing<Vec<u8>> {
    let mut symbols = Zeroizing::new(Vec::with_capacity(code.len()));
    symbols.extend(
        code.chars()
            .filter(|symbol| *symbol != '-' && !symbol.is_whitespace())
            // A non-ASCII character becomes a byte that neither code format accepts.
            .map(|symbol| u8::try_from(symbol).unwrap_or(0).to_ascii_uppercase()),
    );
    symbols
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: [u8; ID_BYTES] = [7; ID_BYTES];
    const DATA_KEY: [u8; KEY_BYTES] = [9; KEY_BYTES];

    fn issue_hex(secret: [u8; KEY_BYTES]) -> (String, RecoveryEnvelope) {
        let aad = associated_data(HEX_DOMAIN, &ID, &[]);
        let (nonce, ciphertext) = seal(&secret, &aad, &mut DATA_KEY.clone()).unwrap();
        let envelope = RecoveryEnvelope {
            version: HEX_VERSION,
            salt: None,
            nonce,
            ciphertext,
        };
        (hex::encode(secret), envelope)
    }

    #[test]
    fn alphabet_has_32_distinct_unambiguous_symbols() {
        let unique: std::collections::HashSet<_> = ALPHABET.iter().collect();
        assert_eq!(unique.len(), 32);
        assert!(!ALPHABET.iter().any(|symbol| b"0O1I".contains(symbol)));
    }

    #[test]
    fn issues_six_groups_and_accepts_loose_typing() {
        let (code, envelope) = issue(&ID, &DATA_KEY).unwrap();
        let groups: Vec<_> = code.split('-').collect();
        assert_eq!(code.len(), 29);
        assert_eq!(groups.len(), 6);
        assert!(groups.iter().all(|group| {
            group.len() == 4 && group.bytes().all(|symbol| ALPHABET.contains(&symbol))
        }));
        assert_eq!(envelope.version, 2);
        assert!(envelope.salt.is_some());

        for typed in [
            code.to_string(),
            code.to_lowercase(),
            code.replace('-', ""),
            format!("  {} ", code.replace('-', " ").to_lowercase()),
        ] {
            assert_eq!(&unwrap(&typed, &ID, &envelope).unwrap()[..], DATA_KEY);
        }
    }

    #[test]
    fn rejects_wrong_or_malformed_codes_and_wrappers() {
        let (code, envelope) = issue(&ID, &DATA_KEY).unwrap();
        let (other, other_envelope) = issue(&ID, &DATA_KEY).unwrap();
        assert_ne!(code, other);
        assert_ne!(envelope.salt, other_envelope.salt);
        let (hex_code, _) = issue_hex([5; KEY_BYTES]);
        let non_ascii = format!("{}\u{662}", &code[..28]);
        for wrong in ["", &other, &code[..28], &non_ascii, &hex_code] {
            assert_eq!(
                unwrap(wrong, &ID, &envelope).err(),
                Some(VaultError::AuthenticationFailed)
            );
        }
        assert_eq!(
            unwrap(&code, &[8; ID_BYTES], &envelope).err(),
            Some(VaultError::AuthenticationFailed)
        );

        let mut changed = envelope.clone();
        changed.salt = other_envelope.salt;
        assert_eq!(
            unwrap(&code, &ID, &changed).err(),
            Some(VaultError::AuthenticationFailed)
        );
        changed.salt = None;
        assert_eq!(
            unwrap(&code, &ID, &changed).err(),
            Some(VaultError::InvalidEncoding)
        );
        changed.version = 3;
        assert_eq!(
            unwrap(&code, &ID, &changed).err(),
            Some(VaultError::UnsupportedVersion(3))
        );
    }

    #[test]
    fn grouped_wrappers_are_bound_to_vault_and_version() {
        let (code, envelope) = issue(&ID, &DATA_KEY).unwrap();
        let salt = decode_fixed::<SALT_BYTES>(envelope.salt.as_deref().unwrap()).unwrap();
        let nonce = decode_fixed::<NONCE_BYTES>(&envelope.nonce).unwrap();
        let size = KEY_BYTES + TAG_BYTES;
        let sealed = || decode_ciphertext(&envelope.ciphertext, size..=size).unwrap();
        let key = derive_key(&normalize(&code), &salt).unwrap();
        let context = |version: u32| [&version.to_be_bytes()[..], &salt[..]].concat();

        let bound = associated_data(GROUPED_DOMAIN, &ID, &context(2));
        assert_eq!(&open(&key, &bound, nonce, sealed()).unwrap()[..], DATA_KEY);
        for other in [
            associated_data(GROUPED_DOMAIN, &ID, &context(3)),
            associated_data(GROUPED_DOMAIN, &ID, &salt),
            associated_data(GROUPED_DOMAIN, &[8; ID_BYTES], &context(2)),
            associated_data(HEX_DOMAIN, &ID, &context(2)),
        ] {
            assert!(open(&key, &other, nonce, sealed()).is_err());
        }
    }

    #[test]
    fn original_hexadecimal_codes_still_open() {
        let (code, envelope) = issue_hex(std::array::from_fn(|index| index as u8 * 7));
        let stored = serde_json::to_string(&envelope).unwrap();
        assert!(!stored.contains("salt"));
        let envelope: RecoveryEnvelope = serde_json::from_str(&stored).unwrap();
        let grouped = code
            .to_uppercase()
            .as_bytes()
            .chunks(4)
            .map(|group| std::str::from_utf8(group).unwrap())
            .collect::<Vec<_>>()
            .join("-");
        for typed in [&code, &format!(" {code}\n"), &grouped] {
            assert_eq!(&unwrap(typed, &ID, &envelope).unwrap()[..], DATA_KEY);
        }
        assert_eq!(
            unwrap(&"0".repeat(64), &ID, &envelope).err(),
            Some(VaultError::AuthenticationFailed)
        );
    }
}
