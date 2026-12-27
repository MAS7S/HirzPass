use std::{path::Path, time::Duration};

use reqwest::{StatusCode, Url, blocking::Client};
use serde::Deserialize;
use serde_json::{Value, json};
use vault_core::{BackupRecord, RecordEnvelope, VaultHeader};
use zeroize::Zeroizing;

const FIREBASE_CONFIG: &str = include_str!("../../../web/firebase.production.json");
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    api_key: String,
    project_id: String,
    auth_domain: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    local_id: String,
    email: String,
    id_token: String,
}

pub struct Session {
    client: Client,
    config: Config,
    uid: String,
    pub email: String,
    pub administrator: bool,
    token: Zeroizing<String>,
}

pub struct Invitation {
    pub email: String,
    pub active: bool,
    pub first_access: bool,
}

pub struct CloudVault {
    pub header: VaultHeader,
    pub records: Vec<BackupRecord>,
}

struct SystemBrowser;

impl crate::google_oauth::Browser for SystemBrowser {
    fn open(&mut self, address: &Url) -> std::result::Result<(), crate::google_oauth::GoogleError> {
        webbrowser::open(address.as_str()).map_err(|_| crate::google_oauth::GoogleError::Browser)
    }
}

pub fn uses_bundled_google_configuration() -> bool {
    crate::google_oauth::uses_bundled_configuration()
}

impl Session {
    pub fn sign_in(email: &str, password: &str) -> Result<Self> {
        let client = client()?;
        let config: Config = serde_json::from_str(FIREBASE_CONFIG)?;
        let identity = identity(
            &client,
            &config,
            "signInWithPassword",
            json!({ "email": email, "password": password, "returnSecureToken": true }),
        )?;
        Self::verify_access(client, config, identity, false)
    }

    pub fn sign_in_google(credentials: &Path) -> Result<Self> {
        let client = client()?;
        let config: Config = serde_json::from_str(FIREBASE_CONFIG)?;
        let (google_token, page) = crate::google_oauth::sign_in(&client, Some(credentials), &mut SystemBrowser)?;
        let mut post = Url::parse("https://oauth.example/")?;
        post.query_pairs_mut()
            .append_pair("providerId", "google.com")
            .append_pair("id_token", &google_token);
        let identity = identity(
            &client,
            &config,
            "signInWithIdp",
            json!({
                "postBody": post.query().ok_or("Google sign-in request could not be created")?,
                "requestUri": format!("https://{}/__/auth/handler", config.auth_domain),
                "returnSecureToken": true,
            }),
        )?;
        page.finish(true);
        Self::verify_access(client, config, identity, true)
    }

    fn verify_access(
        client: Client,
        config: Config,
        identity: Identity,
        google: bool,
    ) -> Result<Self> {
        let mut session = Self {
            client,
            config,
            uid: identity.local_id,
            email: identity.email,
            administrator: false,
            token: Zeroizing::new(identity.id_token),
        };
        if google {
            let response = session
                .client
                .get(session.document(&["invitations"])?)
                .query(&[("pageSize", "1")])
                .bearer_auth(&*session.token)
                .send()?;
            // The rules allow listing invitations only to the verified Google owner.
            // A missing document or any other error never confers administrative access.
            if response.status() == StatusCode::OK {
                session.administrator = true;
                return Ok(session);
            }
            if response.status() != StatusCode::FORBIDDEN {
                return Err("Firebase could not verify administrative access".into());
            }
        }
        let email = session.email.to_lowercase();
        if let Some(invitation) = session.get(&["invitations", &email], None)? {
            if boolean(&invitation, "active") {
                if invitation.pointer("/fields/firstAccessAt").is_none() {
                    // A simultaneous first sign-in can write the marker before this request.
                    let _ = session.record_access(&email, &invitation);
                }
                return Ok(session);
            }
        } else if session
            .get(&["approvedUsers", &session.uid], None)?
            .is_some_and(|value| boolean(&value, "active"))
        {
            return Ok(session);
        }
        Err("This verified account does not have an active HirzPass invitation".into())
    }

    pub fn list_access(&self) -> Result<Vec<Invitation>> {
        self.require_admin()?;
        let mut invitations = self
            .list(&["invitations"], None)?
            .into_iter()
            .map(|item| {
                Ok(Invitation {
                    email: document_id(&item)?.to_owned(),
                    active: boolean(&item, "active"),
                    first_access: item.pointer("/fields/firstAccessAt").is_some(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        invitations.sort_by(|a, b| a.email.cmp(&b.email));
        Ok(invitations)
    }

    pub fn set_access(&self, email: &str, active: bool) -> Result<()> {
        self.require_admin()?;
        let email = email.trim().to_lowercase();
        if email.len() > 254 || !email.contains('@') || email.contains('/') {
            return Err("enter a valid email address".into());
        }
        let name = self.document_name(&["invitations", &email]);
        self.commit(json!({
            "update": { "name": name, "fields": { "active": { "booleanValue": active } } },
            "updateMask": { "fieldPaths": ["active"] },
            "updateTransforms": [{ "fieldPath": "updatedAt", "setToServerValue": "REQUEST_TIME" }],
        }))
    }

    pub fn download(&self) -> Result<CloudVault> {
        let source = self
            .client
            .post(self.endpoint("documents:beginTransaction")?)
            .bearer_auth(&*self.token)
            .json(&json!({"options": {"readOnly": {}}}))
            .send()?;
        let source = successful(source)?.json::<Value>()?;
        let transaction = source["transaction"]
            .as_str()
            .ok_or("cloud snapshot was unavailable")?;
        let result = self.read_snapshot(transaction);
        let _ = self
            .client
            .post(self.endpoint("documents:rollback")?)
            .bearer_auth(&*self.token)
            .json(&json!({"transaction": transaction}))
            .send();
        result
    }

    fn read_snapshot(&self, transaction: &str) -> Result<CloudVault> {
        let path = ["users", self.uid.as_str(), "vault", "header"];
        let item = self
            .get(&path, Some(transaction))?
            .ok_or("This account has no cloud vault")?;
        if boolean(&item, "deleting") {
            return Err("Cloud vault deletion is in progress".into());
        }
        let header = VaultHeader {
            version: integer(&item, "version")?,
            vault_id: field(&item, "vaultId", "stringValue")?.to_owned(),
            salt: bytes(&item, "salt")?,
            nonce: bytes(&item, "nonce")?,
            ciphertext: bytes(&item, "ciphertext")?,
        };
        let records = self
            .list(
                &["users", &self.uid, "vault", "header", "records"],
                Some(transaction),
            )?
            .into_iter()
            .map(|item| {
                Ok(BackupRecord {
                    id: document_id(&item)?.to_owned(),
                    envelope: RecordEnvelope {
                        version: integer(&item, "version")?,
                        revision: integer(&item, "revision")?,
                        nonce: bytes(&item, "nonce")?,
                        ciphertext: bytes(&item, "ciphertext")?,
                    },
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(CloudVault { header, records })
    }

    fn list(&self, path: &[&str], transaction: Option<&str>) -> Result<Vec<Value>> {
        let mut result = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut url = self.document(path)?;
            url.query_pairs_mut().append_pair("pageSize", "100");
            if let Some(transaction) = transaction {
                url.query_pairs_mut()
                    .append_pair("transaction", transaction);
            }
            if let Some(cursor) = &cursor {
                url.query_pairs_mut().append_pair("pageToken", cursor);
            }
            let mut page = successful(self.client.get(url).bearer_auth(&*self.token).send()?)?
                .json::<Value>()?;
            if let Some(items) = page.get_mut("documents").and_then(Value::as_array_mut) {
                result.append(items);
            }
            cursor = page["nextPageToken"]
                .as_str()
                .filter(|token| !token.is_empty())
                .map(str::to_owned);
            if cursor.is_none() {
                return Ok(result);
            }
        }
    }

    fn get(&self, path: &[&str], transaction: Option<&str>) -> Result<Option<Value>> {
        let mut url = self.document(path)?;
        if let Some(transaction) = transaction {
            url.query_pairs_mut()
                .append_pair("transaction", transaction);
        }
        let result = self.client.get(url).bearer_auth(&*self.token).send()?;
        if result.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(successful(result)?.json()?))
    }

    fn record_access(&self, email: &str, invitation: &Value) -> Result<()> {
        let updated = invitation["updateTime"]
            .as_str()
            .ok_or("missing invitation timestamp")?;
        self.commit(json!({
            "transform": {
                "document": self.document_name(&["invitations", email]),
                "fieldTransforms": [{ "fieldPath": "firstAccessAt", "setToServerValue": "REQUEST_TIME" }],
            },
            "currentDocument": { "updateTime": updated },
        }))
    }

    fn commit(&self, write: Value) -> Result<()> {
        successful(
            self.client
                .post(self.endpoint("documents:commit")?)
                .bearer_auth(&*self.token)
                .json(&json!({ "writes": [write] }))
                .send()?,
        )?;
        Ok(())
    }

    fn require_admin(&self) -> Result<()> {
        if !self.administrator {
            return Err("Sign in with the verified owner Google account".into());
        }
        Ok(())
    }

    fn endpoint(&self, command: &str) -> Result<Url> {
        Ok(Url::parse(&format!(
            "https://firestore.googleapis.com/v1/projects/{}/databases/(default)/{command}",
            self.config.project_id
        ))?)
    }

    fn document(&self, path: &[&str]) -> Result<Url> {
        let mut url = self.endpoint("documents")?;
        url.path_segments_mut()
            .map_err(|_| "invalid Firestore endpoint")?
            .extend(path);
        Ok(url)
    }

    fn document_name(&self, path: &[&str]) -> String {
        format!(
            "projects/{}/databases/(default)/documents/{}",
            self.config.project_id,
            path.join("/")
        )
    }
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

fn identity(client: &Client, config: &Config, method: &str, arguments: Value) -> Result<Identity> {
    let response = client
        .post(format!(
            "https://identitytoolkit.googleapis.com/v1/accounts:{method}"
        ))
        .query(&[("key", &config.api_key)])
        .json(&arguments)
        .send()?;
    if !response.status().is_success() {
        let error = response.json::<Value>().unwrap_or_default();
        let code = error
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("Firebase sign-in failed");
        let safe = if code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte == b'_')
        {
            code
        } else {
            "Firebase sign-in failed"
        };
        return Err(safe.to_owned().into());
    }
    Ok(response.json()?)
}

fn successful(response: reqwest::blocking::Response) -> Result<reqwest::blocking::Response> {
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Cloud request failed ({status})").into());
    }
    Ok(response)
}

fn document_id(value: &Value) -> Result<&str> {
    Ok(value["name"]
        .as_str()
        .and_then(|name| name.rsplit('/').next())
        .ok_or("missing document name")?)
}

fn field<'a>(value: &'a Value, key: &str, kind: &str) -> Result<&'a str> {
    Ok(value["fields"][key][kind]
        .as_str()
        .ok_or("invalid encrypted Firestore document")?)
}

fn boolean(value: &Value, key: &str) -> bool {
    value["fields"][key]["booleanValue"]
        .as_bool()
        .unwrap_or(false)
}

fn integer(value: &Value, key: &str) -> Result<u32> {
    Ok(field(value, key, "integerValue")?.parse()?)
}

fn bytes(value: &Value, key: &str) -> Result<String> {
    let value = field(value, key, "bytesValue")?;
    Ok(value
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_"))
}
