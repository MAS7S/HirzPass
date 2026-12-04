//! ES256 authenticator operations. The platform adapter must authenticate the
//! user and authorize the calling origin for the RP before invoking either.
use crate::{RecordEnvelope, RecordPayload, Result, Vault, VaultError};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde::Serialize;
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyRegistration {
    pub credential_id: String,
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

impl Vault {
    pub fn create_site_passkey(&self, record_id: &str, rp: &str) -> Result<PasskeyRegistration> {
        let mut data = auth_data(rp, 0x45)?;
        let mut scalar = Zeroizing::new([0u8; 32]);
        let key = loop {
            crate::crypto::randomize(&mut scalar[..])?;
            if let Ok(key) = SigningKey::from_slice(&scalar[..]) {
                break key;
            }
        };
        let id = crate::crypto::random_bytes::<32>()?;
        let mut secret = Zeroizing::new(data[..32].to_vec());
        secret.reserve_exact(64);
        secret.extend(id);
        secret.extend_from_slice(&scalar[..]);
        let sealed_key = self.seal_record(record_id, 1, &secret)?;
        scalar.zeroize();
        data.extend([0; 16]); // No identifying AAGUID.
        data.extend([0, 32]);
        data.extend(id);
        let point = key.verifying_key().to_encoded_point(false);
        // COSE_Key {1:2, 3:-7, -1:1, -2:x, -3:y}.
        data.extend([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32]);
        data.extend_from_slice(&point.as_bytes()[1..33]);
        data.extend([0x22, 0x58, 32]);
        data.extend_from_slice(&point.as_bytes()[33..]);
        // Canonical CBOR attestation object with "none" attestation.
        let mut attestation = b"\xa3\x63fmt\x64none\x67attStmt\xa0\x68authData\x58".to_vec();
        attestation.push(data.len() as u8);
        attestation.extend(data);
        Ok(PasskeyRegistration {
            credential_id: B64.encode(id),
            attestation_object: B64.encode(attestation),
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
        let data = auth_data(rp, 5)?;
        let RecordPayload::Active(secret) = self.open_record(record_id, sealed)? else {
            return Err(VaultError::AuthenticationFailed);
        };
        if secret.len() != 96
            || secret[..32] != data[..32]
            || B64.encode(&secret[32..64]) != credential_id
            || client_hash.len() != 32
        {
            return Err(VaultError::AuthenticationFailed);
        }
        let key = SigningKey::from_slice(&secret[64..]).map_err(|_| VaultError::Cryptography)?;
        let mut message = data.clone();
        message.extend_from_slice(client_hash);
        let signature: Signature = key.sign(&message);
        Ok(PasskeyAssertion {
            authenticator_data: B64.encode(data),
            signature: B64.encode(signature.to_der().as_bytes()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{VerifyingKey, signature::Verifier};

    #[test]
    fn registration_signature_and_scope() {
        let mut vault = Vault::create(b"a long test-only passphrase").unwrap();
        let record = Vault::new_record_id().unwrap();
        let rp = "example.org";
        let registration = vault.create_site_passkey(&record, rp).unwrap();
        let attestation = B64.decode(registration.attestation_object).unwrap();
        let data = &attestation[attestation.len() - 164..];
        assert_eq!(&data[..32], &Sha256::digest(rp.as_bytes())[..]);
        assert_eq!(data[32], 0x45);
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
