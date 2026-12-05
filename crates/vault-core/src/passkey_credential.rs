//! Synchronized ES256 credentials. The caller verifies the RP/origin relationship,
//! challenge, and user presence/verification before supplying ceremony inputs.
use crate::{MAX_RECORD_BYTES, RecordEnvelope, RecordPayload, Result, Vault, VaultError};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use minicbor::Encoder;
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use zeroize::{Zeroize, Zeroizing};

// Allocate the scalar before writing any secret bytes. Moving a credential only
// moves the box. Deserialization errors drop the partially filled wiping buffer.
#[derive(Serialize)]
#[serde(transparent)]
struct Scalar(Box<Zeroizing<[u8; 32]>>);

impl Scalar {
    fn empty() -> Self {
        Self(Box::new(Zeroizing::new([0; 32])))
    }
    fn wipe(&mut self) {
        self.0.zeroize();
    }
}

impl<'de> Deserialize<'de> for Scalar {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct Bytes;
        impl<'de> serde::de::Visitor<'de> for Bytes {
            type Value = Scalar;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("32 ES256 scalar bytes")
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Scalar, A::Error> {
                let mut key = Scalar::empty();
                for slot in key.0.iter_mut() {
                    *slot = seq
                        .next_element()?
                        .ok_or_else(|| serde::de::Error::custom("short scalar"))?;
                }
                if seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                    return Err(serde::de::Error::custom("long scalar"));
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
    private_key: Scalar,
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

pub struct Registration {
    pub credential_id: [u8; 32],
    pub client_data_json: Vec<u8>,
    pub attestation_object: Vec<u8>,
    pub envelope: RecordEnvelope,
}

pub struct Assertion {
    pub client_data_json: Vec<u8>,
    pub authenticator_data: Vec<u8>,
    pub signature_der: Vec<u8>,
}

impl Ceremony<'_> {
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
        let flags = 0x18
            | u8::from(self.user_present)
            | (u8::from(self.user_verified) << 2)
            | (u8::from(attested) << 6);
        crate::webauthn::auth_data(self.rp_id, flags)
    }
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

fn attestation(data: &[u8]) -> Result<Vec<u8>> {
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
        if user.handle.is_empty() || user.handle.len() > 64 {
            return Err(VaultError::InvalidInput("invalid user handle length"));
        }
        let client_data_json = ceremony.client_data("webauthn.create")?;
        let mut data = ceremony.auth_data(true)?;
        let credential_id = crate::crypto::random_bytes::<32>()?;
        let mut scalar = Scalar::empty();
        let key = loop {
            crate::crypto::randomize(&mut scalar.0[..])?;
            if let Ok(key) = SigningKey::from_slice(&scalar.0[..]) {
                break key;
            }
        };
        let cose = cose_key(&key)?;
        drop(key);
        data.extend([0; 16]);
        data.extend((credential_id.len() as u16).to_be_bytes());
        data.extend(credential_id);
        data.extend(&cose);
        let mut item = Credential {
            kind: ItemType::PasskeyCredential,
            credential_id: B64.encode(credential_id),
            rp_id: ceremony.rp_id.into(),
            rp_name: rp_name.into(),
            user_handle: B64.encode(user.handle),
            user_name: user.name.into(),
            user_display_name: user.display_name.into(),
            private_key: scalar,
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
            attestation_object: attestation(&data)?,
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
        let key = SigningKey::from_slice(&item.private_key.0[..])
            .map_err(|_| VaultError::Cryptography)?;
        item.private_key.wipe();
        drop(item);
        drop(bytes);
        let client_data_json = ceremony.client_data("webauthn.get")?;
        let authenticator_data = ceremony.auth_data(false)?;
        let mut signed = authenticator_data.clone();
        signed.extend(Sha256::digest(&client_data_json));
        let signature: Signature = key.sign(&signed);
        Ok(Assertion {
            client_data_json,
            authenticator_data,
            signature_der: signature.to_der().as_bytes().to_vec(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use minicbor::Decoder;
    use p256::ecdsa::{VerifyingKey, signature::Verifier};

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
        assert_eq!(data[32], 0x5d);
        assert_eq!(&data[33..53], &[0; 20]);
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
        let native_origin = format!("android:apk-key-hash:{}", B64.encode([0xfc; 32]));
        c.origin = &native_origin;
        c.user_verified = false;
        let assertion = vault
            .assert_passkey_credential(&id, &r.envelope, &r.credential_id, &c)
            .unwrap();
        let assertion_client: serde_json::Value =
            serde_json::from_slice(&assertion.client_data_json).unwrap();
        assert_eq!(assertion_client["origin"], native_origin);
        assert_eq!(assertion.authenticator_data.len(), 37);
        assert_eq!(&assertion.authenticator_data[32..], &[0x19, 0, 0, 0, 0]);
        c.user_present = false;
        assert_eq!(c.auth_data(false).unwrap()[32], 0x18);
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
        assert_eq!(&item.private_key.0[..], &[0; 32]);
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
