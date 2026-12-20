//! Site authenticator operations. The platform adapter must authenticate the
//! user and authorize the calling origin for the RP before invoking either.
use crate::{RecordEnvelope, RecordPayload, Result, Vault, VaultError};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use minicbor::Encoder;
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use rsa::{
    pkcs8::{DecodePrivateKey, EncodePrivateKey, EncodePublicKey},
    traits::PublicKeyParts,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub(crate) const ES256: i32 = -7;
pub(crate) const EDDSA: i32 = -8;
pub(crate) const RS256: i32 = -257;
// NativePasskeys.kt uses 8f92fe5b-d775-4f7b-856c-e3c4187bb608 in network byte order.
pub(crate) const HIRZPASS_AAGUID: [u8; 16] = [
    0x8f, 0x92, 0xfe, 0x5b, 0xd7, 0x75, 0x4f, 0x7b, 0x85, 0x6c, 0xe3, 0xc4, 0x18, 0x7b, 0xb6, 0x08,
];
const VERIFIED: u8 = 0x05; // UP | UV
const BACKUP_ELIGIBLE: u8 = 0x08; // Syncable; no proof of a completed backup.
const ATTESTED: u8 = 0x40;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyRegistration {
    pub credential_id: String,
    pub public_key_algorithm: i32,
    pub public_key: String,
    pub authenticator_data: String,
    pub attestation_object: String,
    pub sealed_key: RecordEnvelope,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyAssertion {
    pub authenticator_data: String,
    pub signature: String,
}

pub(crate) fn auth_data(rp: &str, flags: u8) -> Result<Vec<u8>> {
    if rp.is_empty() || rp.len() > 253 || !rp.is_ascii() {
        return Err(VaultError::InvalidInput("invalid relying party"));
    }
    let mut data = Sha256::digest(rp.as_bytes()).to_vec();
    data.push(flags);
    data.extend([0; 4]); // Counterless authenticator.
    Ok(data)
}

fn cose_key(key: &SigningKey) -> Result<Vec<u8>> {
    let point = key.verifying_key().to_encoded_point(false);
    let mut encoder = Encoder::new(Vec::new());
    // RFC 8949 deterministic key order: 1, 3, -1, -2, -3.
    let mut encode =
        || -> std::result::Result<(), minicbor::encode::Error<std::convert::Infallible>> {
            encoder
                .map(5)?
                .u8(1)?
                .u8(2)?
                .u8(3)?
                .i8(-7)?
                .i8(-1)?
                .u8(1)?
                .i8(-2)?
                .bytes(&point.as_bytes()[1..33])?
                .i8(-3)?
                .bytes(&point.as_bytes()[33..65])?;
            Ok(())
        };
    encode().map_err(|_| VaultError::InvalidEncoding)?;
    Ok(encoder.into_writer())
}

pub(crate) fn attestation(data: &[u8]) -> Result<Vec<u8>> {
    let mut enc = Encoder::new(Vec::new());
    let mut encode =
        || -> std::result::Result<(), minicbor::encode::Error<std::convert::Infallible>> {
            enc.map(3)?
                .str("fmt")?
                .str("none")?
                .str("attStmt")?
                .map(0)?
                .str("authData")?
                .bytes(data)?;
            Ok(())
        };
    encode().map_err(|_| VaultError::InvalidEncoding)?;
    Ok(enc.into_writer())
}

pub(crate) struct KeyMaterial {
    pub(crate) private: Zeroizing<Vec<u8>>,
    pub(crate) cose: Vec<u8>,
    spki: Vec<u8>,
}

pub(crate) fn generate(alg: i32) -> Result<KeyMaterial> {
    let mut enc = minicbor::Encoder::new(Vec::new());
    let bad_cbor = |_| VaultError::InvalidEncoding;
    let (private, spki) = match alg {
        ES256 => {
            let mut scalar = Zeroizing::new(vec![0; 32]);
            loop {
                crate::crypto::randomize(&mut scalar)?;
                if let Ok(key) = SigningKey::from_slice(&scalar) {
                    // RFC 5480 id-ecPublicKey, prime256v1 and an uncompressed point.
                    let mut spki =
                        hex::decode("3059301306072a8648ce3d020106082a8648ce3d030107034200")
                            .map_err(|_| VaultError::InvalidEncoding)?;
                    spki.extend(key.verifying_key().to_encoded_point(false).as_bytes());
                    return Ok(KeyMaterial {
                        private: scalar,
                        cose: cose_key(&key)?,
                        spki,
                    });
                }
            }
        }
        EDDSA => {
            let mut seed = Zeroizing::new([0; 32]);
            crate::crypto::randomize(&mut seed[..])?;
            let key = ed25519_dalek::SigningKey::from_bytes(&seed);
            // OKP, EdDSA, Ed25519, compressed public key.
            enc.map(4)
                .and_then(|e| {
                    e.u8(1)?
                        .u8(1)?
                        .u8(3)?
                        .i32(alg)?
                        .i8(-1)?
                        .u8(6)?
                        .i8(-2)?
                        .bytes(key.verifying_key().as_bytes())
                })
                .map_err(bad_cbor)?;
            // RFC 8410 id-Ed25519 SubjectPublicKeyInfo.
            let mut spki = vec![0x30, 42, 0x30, 5, 6, 3, 43, 101, 112, 3, 33, 0];
            spki.extend(key.verifying_key().as_bytes());
            (Zeroizing::new(seed.to_vec()), spki)
        }
        RS256 => {
            let key = rsa::PrivateKey::new(&mut getrandom::SysRng, 2048)
                .map_err(|_| VaultError::Cryptography)?;
            enc.map(4)
                .and_then(|e| {
                    e.u8(1)?
                        .u8(3)?
                        .u8(3)?
                        .i32(alg)?
                        .i8(-1)?
                        .bytes(&key.n().to_be_bytes())?
                        .i8(-2)?
                        .bytes(&key.e().to_be_bytes_trimmed_vartime())
                })
                .map_err(bad_cbor)?;
            let der = key.to_pkcs8_der().map_err(|_| VaultError::Cryptography)?;
            let spki = key
                .to_public_key()
                .to_public_key_der()
                .map_err(|_| VaultError::Cryptography)?;
            (
                Zeroizing::new(der.as_bytes().to_vec()),
                spki.as_bytes().to_vec(),
            )
        }
        _ => return Err(VaultError::InvalidInput("unsupported passkey algorithm")),
    };
    Ok(KeyMaterial {
        private,
        cose: enc.into_writer(),
        spki,
    })
}

pub(crate) fn sign(alg: i32, secret: &[u8], message: &[u8]) -> Result<Vec<u8>> {
    match alg {
        ES256 => {
            let key = SigningKey::from_slice(secret).map_err(|_| VaultError::Cryptography)?;
            let signature: Signature = key.sign(message);
            Ok(signature.to_der().as_bytes().to_vec())
        }
        EDDSA => {
            let key = ed25519_dalek::SigningKey::try_from(secret)
                .map_err(|_| VaultError::Cryptography)?;
            Ok(key.sign(message).to_bytes().to_vec())
        }
        RS256 => rsa::PrivateKey::from_pkcs8_der(secret)
            .map_err(|_| VaultError::InvalidEncoding)?
            .pkcs1v15_sign::<Sha256>(message)
            .map_err(|_| VaultError::Cryptography),
        _ => Err(VaultError::InvalidEncoding),
    }
}

impl Vault {
    pub fn create_site_passkey(&self, record_id: &str, rp: &str) -> Result<PasskeyRegistration> {
        self.create_site_passkey_with_alg(record_id, rp, ES256)
    }

    pub fn create_site_passkey_with_alg(
        &self,
        record_id: &str,
        rp: &str,
        alg: i32,
    ) -> Result<PasskeyRegistration> {
        let mut data = auth_data(rp, VERIFIED | BACKUP_ELIGIBLE | ATTESTED)?;
        let KeyMaterial {
            private,
            cose,
            spki,
        } = generate(alg)?;
        let id = crate::crypto::random_bytes::<32>()?;
        // Legacy records contain rpHash || id || scalar. New records insert
        // a signed big-endian COSE algorithm before the private key.
        let mut secret = Zeroizing::new(Vec::with_capacity(68 + private.len()));
        secret.extend_from_slice(&data[..32]);
        secret.extend(id);
        secret.extend(alg.to_be_bytes());
        secret.extend_from_slice(&private);
        let sealed_key = self.seal_record(record_id, 1, &secret)?;
        data.extend(HIRZPASS_AAGUID);
        data.extend([0, 32]);
        data.extend(id);
        data.extend(cose);
        Ok(PasskeyRegistration {
            credential_id: B64.encode(id),
            public_key_algorithm: alg,
            public_key: B64.encode(spki),
            authenticator_data: B64.encode(&data),
            attestation_object: B64.encode(attestation(&data)?),
            sealed_key,
        })
    }

    pub fn sign_site_passkey(
        &self,
        record_id: &str,
        sealed: &RecordEnvelope,
        rp: &str,
        credential_id: &str,
        client_hash: &[u8],
    ) -> Result<PasskeyAssertion> {
        let RecordPayload::Active(secret) = self.open_record(record_id, sealed)? else {
            return Err(VaultError::AuthenticationFailed);
        };
        let legacy = secret.len() == 96;
        let data = auth_data(rp, VERIFIED | if legacy { 0 } else { BACKUP_ELIGIBLE })?;
        if secret.len() < 96
            || secret[..32] != data[..32]
            || B64.encode(&secret[32..64]) != credential_id
            || client_hash.len() != 32
        {
            return Err(VaultError::AuthenticationFailed);
        }
        let (alg, private) = if legacy {
            (ES256, &secret[64..])
        } else {
            (
                i32::from_be_bytes(secret[64..68].try_into().unwrap()),
                &secret[68..],
            )
        };
        let mut message = data.clone();
        message.extend_from_slice(client_hash);
        let signature = sign(alg, private, &message)?;
        Ok(PasskeyAssertion {
            authenticator_data: B64.encode(data),
            signature: B64.encode(signature),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{VerifyingKey, signature::Verifier};

    #[test]
    fn registration_matches_android_aaguid() {
        let vault = Vault::create(b"a long test-only passphrase").unwrap();
        let record = Vault::new_record_id().unwrap();
        let registration = vault.create_site_passkey(&record, "example.org").unwrap();
        let data = B64.decode(registration.authenticator_data).unwrap();
        assert_eq!(&data[33..37], &[0; 4]);
        assert_eq!(
            hex::encode(&data[37..53]),
            "8f92fe5bd7754f7b856ce3c4187bb608"
        );
    }

    // Known-answer tests: secrets already stored in vaults must keep producing the same
    // public keys and valid signatures across p256 and ed25519-dalek upgrades.
    #[test]
    fn stored_es256_secret_keeps_its_public_key_and_signs() {
        // RFC 6979 appendix A.2.5 P-256 key pair.
        let secret =
            hex::decode("c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721")
                .unwrap();
        let key = SigningKey::from_slice(&secret).unwrap();
        assert_eq!(
            hex::encode(key.verifying_key().to_encoded_point(false).as_bytes()),
            concat!(
                "04",
                "60fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb6",
                "7903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299"
            )
        );
        let message = b"sample";
        let signature = Signature::from_der(&sign(ES256, &secret, message).unwrap()).unwrap();
        key.verifying_key().verify(message, &signature).unwrap();
    }

    #[test]
    fn stored_ed25519_secret_matches_rfc8032_vector() {
        // RFC 8032 section 7.1, test 1 (empty message).
        let seed =
            hex::decode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
                .unwrap();
        let key = ed25519_dalek::SigningKey::try_from(seed.as_slice()).unwrap();
        assert_eq!(
            hex::encode(key.verifying_key().to_bytes()),
            "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
        );
        assert_eq!(
            hex::encode(sign(EDDSA, &seed, b"").unwrap()),
            concat!(
                "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155",
                "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
            )
        );
    }

    #[test]
    fn registration_signature_and_scope() {
        let mut vault = Vault::create(b"a long test-only passphrase").unwrap();
        let record = Vault::new_record_id().unwrap();
        let rp = "example.org";
        let registration = vault.create_site_passkey(&record, rp).unwrap();
        let attestation = B64.decode(registration.attestation_object).unwrap();
        let data = &attestation[attestation.len() - 164..];
        assert_eq!(&data[..32], &Sha256::digest(rp.as_bytes())[..]);
        assert_eq!(data[32], 0x4d);
        assert_eq!(B64.encode(&data[55..87]), registration.credential_id);
        let mut point = vec![4];
        point.extend_from_slice(&data[97..129]);
        point.extend_from_slice(&data[132..164]);
        let key = VerifyingKey::from_sec1_bytes(&point).unwrap();
        let hash = [7; 32];
        let sign = |v: &Vault, domain| {
            v.sign_site_passkey(
                &record,
                &registration.sealed_key,
                domain,
                &registration.credential_id,
                &hash,
            )
        };
        let assertion = sign(&vault, rp).unwrap();
        let mut message = B64.decode(assertion.authenticator_data).unwrap();
        message.extend(hash);
        let signature = Signature::from_der(&B64.decode(assertion.signature).unwrap()).unwrap();
        key.verify(&message, &signature).unwrap();
        assert!(sign(&vault, "other.org").is_err());
        vault.lock();
        assert!(sign(&vault, rp).is_err());
    }
}
