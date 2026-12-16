//! Synchronized credentials. The caller verifies the RP/origin relationship,
//! challenge, and user presence/verification before supplying ceremony inputs.
use crate::webauthn::{self, EDDSA, ES256, RS256};
use crate::{MAX_RECORD_BYTES, RecordEnvelope, RecordPayload, Result, Vault, VaultError};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use zeroize::{Zeroize, Zeroizing};

// Preallocate before writing any secret bytes. Deserialization errors drop
// the partially filled wiping buffer. The legacy scalar is still a byte array.
const MAX_KEY_BYTES: usize = 4096;
#[derive(Serialize)]
#[serde(transparent)]
struct PrivateKey(Zeroizing<Vec<u8>>);

impl PrivateKey {
    fn wipe(&mut self) {
        self.0.zeroize();
    }
}

impl<'de> Deserialize<'de> for PrivateKey {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct Bytes;
        impl<'de> serde::de::Visitor<'de> for Bytes {
            type Value = PrivateKey;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("passkey private key bytes")
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<PrivateKey, A::Error> {
                let mut key = PrivateKey(Zeroizing::new(Vec::with_capacity(MAX_KEY_BYTES)));
                while let Some(byte) = seq.next_element()? {
                    if key.0.len() == MAX_KEY_BYTES {
                        return Err(serde::de::Error::custom("oversized passkey"));
                    }
                    key.0.push(byte);
                }
                if key.0.len() != 32 && key.0.len() < 256 {
                    return Err(serde::de::Error::custom("invalid key length"));
                }
                Ok(key)
            }
        }
        deserializer.deserialize_seq(Bytes)
    }
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
enum ItemType {
    #[serde(rename = "passkey_credential")]
    PasskeyCredential,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credential {
    #[serde(rename = "type")]
    kind: ItemType,
    credential_id: String,
    rp_id: String,
    rp_name: String,
    user_handle: String,
    user_name: String,
    user_display_name: String,
    private_key: PrivateKey,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    algorithm: Option<i32>,
    public_key: String,
    sign_count: u32,
    created_at: u64,
    #[serde(flatten)]
    extra: BTreeMap<String, serde_json::Value>,
}

pub struct User<'a> {
    pub handle: &'a [u8],
    pub name: &'a str,
    pub display_name: &'a str,
}

pub struct Ceremony<'a> {
    pub rp_id: &'a str,
    pub challenge: &'a [u8],
    pub origin: &'a str,
    pub cross_origin: bool,
    pub user_present: bool,
    pub user_verified: bool,
}

pub struct RegistrationOptions<'a> {
    pub rp_name: &'a str,
    pub algorithms: &'a [i32],
    /// Only a verified privileged web caller can provide the client data hash.
    pub delegated_hash: Option<&'a [u8; 32]>,
}

pub struct Registration {
    pub credential_id: [u8; 32],
    pub client_data_json: Vec<u8>,
    pub attestation_object: Vec<u8>,
    pub envelope: RecordEnvelope,
}

pub struct Assertion {
    pub client_data_json: Vec<u8>,
    pub authenticator_data: Vec<u8>,
    /// WebAuthn signature bytes (DER for ES256, raw for EdDSA and RS256).
    pub signature_der: Vec<u8>,
}

impl Ceremony<'_> {
    fn response_client_data(
        &self,
        kind: &str,
        delegated_hash: Option<&[u8; 32]>,
    ) -> Result<Vec<u8>> {
        if delegated_hash.is_none() {
            return self.client_data(kind);
        }
        if !self.origin.starts_with("https://") || self.challenge.is_empty() {
            return Err(VaultError::InvalidInput("invalid delegated request"));
        }
        Ok(Vec::new())
    }

    fn client_data(&self, kind: &str) -> Result<Vec<u8>> {
        if self.origin.is_empty() || self.challenge.is_empty() {
            return Err(VaultError::InvalidInput("missing origin or challenge"));
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ClientData<'a> {
            #[serde(rename = "type")]
            kind: &'a str,
            challenge: String,
            origin: &'a str,
            cross_origin: bool,
        }
        serde_json::to_vec(&ClientData {
            kind,
            challenge: B64.encode(self.challenge),
            origin: self.origin,
            cross_origin: self.cross_origin,
        })
        .map_err(|_| VaultError::InvalidEncoding)
    }

    fn auth_data(&self, attested: bool) -> Result<Vec<u8>> {
        // A sealed, syncable record alone doesn't establish a completed backup.
        let flags = 0x08
            | u8::from(self.user_present)
            | (u8::from(self.user_verified) << 2)
            | (u8::from(attested) << 6);
        crate::webauthn::auth_data(self.rp_id, flags)
    }
}

impl Vault {
    pub fn create_passkey_credential(
        &self,
        record_id: &str,
        revision: u32,
        ceremony: &Ceremony<'_>,
        rp_name: &str,
        user: User<'_>,
        created_at: u64,
    ) -> Result<Registration> {
        self.create_passkey_credential_with_options(
            record_id,
            revision,
            ceremony,
            RegistrationOptions {
                rp_name,
                algorithms: &[ES256],
                delegated_hash: None,
            },
            user,
            created_at,
        )
    }

    pub fn create_passkey_credential_with_options(
        &self,
        record_id: &str,
        revision: u32,
        ceremony: &Ceremony<'_>,
        options: RegistrationOptions<'_>,
        user: User<'_>,
        created_at: u64,
    ) -> Result<Registration> {
        if user.handle.is_empty() || user.handle.len() > 64 {
            return Err(VaultError::InvalidInput("invalid user handle length"));
        }
        let client_data_json =
            ceremony.response_client_data("webauthn.create", options.delegated_hash)?;
        let mut data = ceremony.auth_data(true)?;
        let credential_id = crate::crypto::random_bytes::<32>()?;
        let alg = if options.algorithms.is_empty() {
            ES256
        } else {
            options
                .algorithms
                .iter()
                .copied()
                .find(|&alg| matches!(alg, ES256 | EDDSA | RS256))
                .ok_or(VaultError::InvalidInput("unsupported passkey algorithm"))?
        };
        let webauthn::KeyMaterial { private, cose, .. } = webauthn::generate(alg)?;
        data.extend(webauthn::HIRZPASS_AAGUID);
        data.extend((credential_id.len() as u16).to_be_bytes());
        data.extend(credential_id);
        data.extend(&cose);
        let mut item = Credential {
            kind: ItemType::PasskeyCredential,
            credential_id: B64.encode(credential_id),
            rp_id: ceremony.rp_id.into(),
            rp_name: options.rp_name.into(),
            user_handle: B64.encode(user.handle),
            user_name: user.name.into(),
            user_display_name: user.display_name.into(),
            private_key: PrivateKey(private),
            algorithm: (alg != ES256).then_some(alg),
            public_key: B64.encode(cose),
            sign_count: 0,
            created_at,
            extra: BTreeMap::new(),
        };
        // A fixed, wiping buffer prevents secret-bearing JSON reallocations.
        let mut buffer = Zeroizing::new(vec![0; MAX_RECORD_BYTES]);
        let mut writer = std::io::Cursor::new(buffer.as_mut_slice());
        serde_json::to_writer(&mut writer, &item)
            .map_err(|_| VaultError::InvalidInput("credential too large"))?;
        let length = writer.position() as usize;
        item.private_key.wipe();
        drop(item);
        let envelope = self.seal_record(record_id, revision, &buffer[..length])?;
        Ok(Registration {
            credential_id,
            client_data_json,
            attestation_object: webauthn::attestation(&data)?,
            envelope,
        })
    }

    pub fn assert_passkey_credential(
        &self,
        record_id: &str,
        envelope: &RecordEnvelope,
        credential_id: &[u8],
        ceremony: &Ceremony<'_>,
    ) -> Result<Assertion> {
        self.assert_passkey_credential_with_hash(record_id, envelope, credential_id, ceremony, None)
    }

    /// Supply a digest only after the platform has verified a privileged web caller.
    /// The browser owns the original JSON in that case, including any topOrigin.
    pub fn assert_passkey_credential_with_hash(
        &self,
        record_id: &str,
        envelope: &RecordEnvelope,
        credential_id: &[u8],
        ceremony: &Ceremony<'_>,
        delegated_hash: Option<&[u8; 32]>,
    ) -> Result<Assertion> {
        let RecordPayload::Active(bytes) = self.open_record(record_id, envelope)? else {
            return Err(VaultError::AuthenticationFailed);
        };
        let mut item: Credential =
            serde_json::from_slice(&bytes).map_err(|_| VaultError::InvalidEncoding)?;
        if item.rp_id != ceremony.rp_id
            || item.credential_id != B64.encode(credential_id)
            || item.sign_count != 0
        {
            return Err(VaultError::AuthenticationFailed);
        }
        drop(bytes);
        let authenticator_data = ceremony.auth_data(false)?;
        let mut signed = authenticator_data.clone();
        let client_data_json = ceremony.response_client_data("webauthn.get", delegated_hash)?;
        if let Some(hash) = delegated_hash {
            signed.extend(hash);
        } else {
            signed.extend(Sha256::digest(&client_data_json));
        }
        let signature = webauthn::sign(
            item.algorithm.unwrap_or(ES256),
            &item.private_key.0,
            &signed,
        )?;
        item.private_key.wipe();
        Ok(Assertion {
            client_data_json,
            authenticator_data,
            signature_der: signature,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use minicbor::Decoder;
    use p256::ecdsa::{Signature, VerifyingKey, signature::Verifier};

    #[test]
    fn client_data_preserves_delegated_web_and_android_origins() {
        for origin in [
            "https://login.example.org:443/",
            "android:apk-key-hash:AbCd_012-xyz",
        ] {
            let ceremony = Ceremony {
                origin,
                challenge: b"challenge",
                rp_id: "example.org",
                user_present: true,
                user_verified: true,
                cross_origin: false,
            };
            for kind in ["webauthn.create", "webauthn.get"] {
                let value: serde_json::Value =
                    serde_json::from_slice(&ceremony.client_data(kind).unwrap()).unwrap();
                assert_eq!(value["origin"], origin);
            }
        }
    }

    #[test]
    fn synced_registration_and_assertion() {
        let vault = Vault::create(b"fixture passphrase for unit tests").unwrap();
        let id = Vault::new_record_id().unwrap();
        let mut c = Ceremony {
            rp_id: "example.org",
            challenge: &[0xfb, 0xff],
            origin: "https://example.org",
            cross_origin: false,
            user_present: true,
            user_verified: true,
        };
        let r = vault
            .create_passkey_credential(
                &id,
                1,
                &c,
                "Site",
                User {
                    handle: &[1],
                    name: "a",
                    display_name: "A",
                },
                123,
            )
            .unwrap();
        let client: serde_json::Value = serde_json::from_slice(&r.client_data_json).unwrap();
        assert_eq!(
            client,
            serde_json::json!({"type":"webauthn.create","challenge":"-_8","origin":c.origin,"crossOrigin":false})
        );
        let mut d = Decoder::new(&r.attestation_object);
        assert_eq!(d.map().unwrap(), Some(3));
        assert_eq!((d.str().unwrap(), d.str().unwrap()), ("fmt", "none"));
        assert_eq!((d.str().unwrap(), d.map().unwrap()), ("attStmt", Some(0)));
        assert_eq!(d.str().unwrap(), "authData");
        let data = d.bytes().unwrap();
        assert_eq!(d.position(), r.attestation_object.len());
        assert_eq!(&data[..32], &Sha256::digest(c.rp_id)[..]);
        assert_eq!(data[32], 0x4d);
        assert_eq!(&data[33..37], &[0; 4]);
        assert_eq!(&data[37..53], &webauthn::HIRZPASS_AAGUID);
        assert_eq!(&data[53..55], &[0, 32]);
        assert_eq!(&data[55..87], &r.credential_id);
        let mut cose = Decoder::new(&data[87..]);
        assert_eq!(cose.map().unwrap(), Some(5));
        for (k, v) in [(1, 2), (3, -7), (-1, 1)] {
            assert_eq!((cose.i8().unwrap(), cose.i8().unwrap()), (k, v));
        }
        let mut point = vec![4];
        for k in [-2, -3] {
            assert_eq!(cose.i8().unwrap(), k);
            let coord = cose.bytes().unwrap();
            assert_eq!(coord.len(), 32);
            point.extend(coord);
        }
        assert_eq!(87 + cose.position(), data.len());
        let verifying = VerifyingKey::from_sec1_bytes(&point).unwrap();
        let hash = [0xa7; 32];
        let delegated = vault
            .assert_passkey_credential_with_hash(
                &id,
                &r.envelope,
                &r.credential_id,
                &c,
                Some(&hash),
            )
            .unwrap();
        assert!(delegated.client_data_json.is_empty());
        let mut message = delegated.authenticator_data;
        message.extend(hash);
        verifying
            .verify(
                &message,
                &Signature::from_der(&delegated.signature_der).unwrap(),
            )
            .unwrap();
        let native_origin = format!("android:apk-key-hash:{}", B64.encode([0xfc; 32]));
        c.origin = &native_origin;
        assert!(
            vault
                .assert_passkey_credential_with_hash(
                    &id,
                    &r.envelope,
                    &r.credential_id,
                    &c,
                    Some(&hash),
                )
                .is_err()
        );
        c.user_verified = false;
        let assertion = vault
            .assert_passkey_credential(&id, &r.envelope, &r.credential_id, &c)
            .unwrap();
        let assertion_client: serde_json::Value =
            serde_json::from_slice(&assertion.client_data_json).unwrap();
        assert_eq!(assertion_client["origin"], native_origin);
        assert_eq!(assertion.authenticator_data.len(), 37);
        assert_eq!(&assertion.authenticator_data[32..], &[0x09, 0, 0, 0, 0]);
        c.user_present = false;
        assert_eq!(c.auth_data(false).unwrap()[32], 0x08);
        let mut signed = assertion.authenticator_data;
        signed.extend(Sha256::digest(assertion.client_data_json));
        let signature = Signature::from_der(&assertion.signature_der).unwrap();
        verifying.verify(&signed, &signature).unwrap();
        for i in 0..signed.len() {
            signed[i] ^= 1;
            assert!(verifying.verify(&signed, &signature).is_err());
            signed[i] ^= 1;
        }
        assert!(
            vault
                .assert_passkey_credential(&id, &r.envelope, &[0; 32], &c)
                .is_err()
        );
        let RecordPayload::Active(raw) = vault.open_record(&id, &r.envelope).unwrap() else {
            panic!()
        };
        let mut item: Credential = serde_json::from_slice(&raw).unwrap();
        assert_eq!(item.public_key, B64.encode(&data[87..]));
        item.private_key.wipe();
        assert!(item.private_key.0.is_empty());
    }

    #[test]
    fn synchronized_keys_prefer_first_supported_algorithm_and_preserve_delegated_hash() {
        let vault = Vault::create(b"fixture passphrase for unit tests").unwrap();
        let c = Ceremony {
            rp_id: "example.org",
            challenge: b"challenge",
            origin: "https://example.org",
            cross_origin: false,
            user_present: true,
            user_verified: true,
        };
        let hash = [0x56; 32];
        for (alg, length) in [(EDDSA, 64), (RS256, 256)] {
            let id = Vault::new_record_id().unwrap();
            let registered = vault
                .create_passkey_credential_with_options(
                    &id,
                    1,
                    &c,
                    RegistrationOptions {
                        rp_name: "Example",
                        algorithms: &[-37, alg, ES256],
                        delegated_hash: Some(&hash),
                    },
                    User {
                        handle: b"user",
                        name: "name",
                        display_name: "Name",
                    },
                    123,
                )
                .unwrap();
            assert!(registered.client_data_json.is_empty());
            let assertion = vault
                .assert_passkey_credential_with_hash(
                    &id,
                    &registered.envelope,
                    &registered.credential_id,
                    &c,
                    Some(&hash),
                )
                .unwrap();
            assert!(assertion.client_data_json.is_empty());
            assert_eq!(assertion.signature_der.len(), length);
            let mut d = Decoder::new(&registered.attestation_object);
            d.map().unwrap();
            for _ in 0..5 {
                d.skip().unwrap();
            }
            let data = d.bytes().unwrap();
            assert_eq!(data[32], 0x4d);
            let mut cose = Decoder::new(&data[87..]);
            assert_eq!(cose.map().unwrap(), Some(4));
            cose.skip().unwrap();
            cose.skip().unwrap();
            assert_eq!(cose.i32().unwrap(), 3);
            assert_eq!(cose.i32().unwrap(), alg);
        }
    }

    #[test]
    fn opaque_old_and_future_records_roundtrip() {
        let vault = Vault::create(b"fixture passphrase for unit tests").unwrap();
        let id = Vault::new_record_id().unwrap();
        for payload in [
            br#"{"title":"legacy","password":"example"}"#.as_slice(),
            br#"{"type":"future","extra":[1,2]}"#.as_slice(),
        ] {
            let envelope = vault.seal_record(&id, 1, payload).unwrap();
            let RecordPayload::Active(bytes) = vault.open_record(&id, &envelope).unwrap() else {
                panic!()
            };
            assert_eq!(bytes.as_slice(), payload);
        }
    }
}
