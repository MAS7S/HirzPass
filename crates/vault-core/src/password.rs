use zeroize::Zeroizing;

use crate::{Result, VaultError, crypto::randomize};

const UPPERCASE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWERCASE: &[u8] = b"abcdefghijklmnopqrstuvwxyz";
const DIGITS: &[u8] = b"0123456789";
const SYMBOLS: &[u8] = b"!@#$%^&*()-_=+[]{}:,.?";
pub const MAX_GENERATED_PASSWORD_LENGTH: usize = 256;

pub struct PasswordOptions {
    pub length: usize,
    pub uppercase: bool,
    pub lowercase: bool,
    pub digits: bool,
    pub symbols: bool,
}

impl Default for PasswordOptions {
    fn default() -> Self {
        Self {
            length: 24,
            uppercase: true,
            lowercase: true,
            digits: true,
            symbols: true,
        }
    }
}

/// Draws uniformly from passwords that contain every selected character class.
pub fn generate_password(options: &PasswordOptions) -> Result<Zeroizing<Vec<u8>>> {
    if !(8..=MAX_GENERATED_PASSWORD_LENGTH).contains(&options.length) {
        return Err(VaultError::InvalidInput(
            "generated password must have 8 to 256 characters",
        ));
    }

    let classes = [
        (options.uppercase, UPPERCASE),
        (options.lowercase, LOWERCASE),
        (options.digits, DIGITS),
        (options.symbols, SYMBOLS),
    ];
    let mut alphabet = Vec::new();
    let mut required = 0u8;
    for (index, (enabled, characters)) in classes.into_iter().enumerate() {
        if enabled {
            let bit = 1 << index;
            required |= bit;
            alphabet.extend(characters.iter().map(|&character| (character, bit)));
        }
    }
    if alphabet.is_empty() {
        return Err(VaultError::InvalidInput(
            "select at least one password character class",
        ));
    }

    let limit = 256 - (256 % alphabet.len());
    let mut entropy = Zeroizing::new([0u8; MAX_GENERATED_PASSWORD_LENGTH]);
    let mut password = Zeroizing::new(vec![0u8; options.length]);
    loop {
        let mut seen = 0;
        let mut filled = 0;
        while filled < password.len() {
            randomize(&mut entropy[..])?;
            for &byte in entropy.iter() {
                let sample = usize::from(byte);
                if sample >= limit {
                    continue;
                }
                let (character, class) = alphabet[sample % alphabet.len()];
                password[filled] = character;
                seen |= class;
                filled += 1;
                if filled == password.len() {
                    break;
                }
            }
        }
        if seen == required {
            return Ok(password);
        }
    }
}
