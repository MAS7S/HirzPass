#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
#[allow(dead_code)]
mod registration;

#[cfg(windows)]
#[path = "../../../src-tauri/src/windows_consent.rs"]
mod windows_consent;

#[cfg(windows)]
mod host {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use serde::{Deserialize, Serialize};
    use std::{
        fs,
        io::{self, Read, Write},
        path::{Path, PathBuf},
        ptr, slice,
    };
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
        UI::WindowsAndMessaging::GetForegroundWindow,
    };
    use zeroize::{Zeroize, Zeroizing};

    const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
    const DPAPI_MAGIC: &[u8] = b"HIRZ-NM-DPAPI-1\0";

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Request {
        action: String,
        #[serde(default)]
        vault_id: String,
        #[serde(default)]
        secret: String,
        #[serde(default)]
        arabic: bool,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Response {
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        available: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        version: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        secret: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error_key: Option<&'static str>,
    }

    fn err(error_key: &'static str) -> Response {
        Response {
            ok: false,
            available: None,
            version: None,
            secret: None,
            error_key: Some(error_key),
        }
    }

    fn is_valid_vault_id(vault_id: &str) -> bool {
        vault_id.len() == 32 && vault_id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }

    fn host_storage_dir() -> io::Result<PathBuf> {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "LOCALAPPDATA missing"))?;
        Ok(base.join("app.hirz.vault").join("native-host"))
    }

    fn secret_file_path(vault_id: &str) -> io::Result<PathBuf> {
        if !is_valid_vault_id(vault_id) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid vaultId"));
        }
        Ok(host_storage_dir()?.join(format!("{vault_id}.bin")))
    }

    fn dpapi_apply(data: &mut [u8], entropy: &[u8], protect: bool) -> io::Result<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(data.len()).map_err(|_| io::ErrorKind::InvalidData)?,
            pbData: data.as_mut_ptr(),
        };
        let mut entropy_buf = entropy.to_vec();
        let mut entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(entropy_buf.len()).map_err(|_| io::ErrorKind::InvalidData)?,
            pbData: entropy_buf.as_mut_ptr(),
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        let ok = unsafe {
            if protect {
                CryptProtectData(
                    &input,
                    ptr::null(),
                    &mut entropy_blob,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    ptr::null_mut(),
                    &mut entropy_blob,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let bytes = if output.cbData == 0 {
            Vec::new()
        } else {
            unsafe { slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec()
        };
        if !output.pbData.is_null() {
            unsafe {
                ptr::write_bytes(output.pbData, 0, output.cbData as usize);
                LocalFree(output.pbData.cast());
            }
        }
        Ok(bytes)
    }

    fn protect_secret(vault_id: &str, mut secret: Vec<u8>) -> io::Result<Vec<u8>> {
        let encrypted = dpapi_apply(&mut secret, vault_id.as_bytes(), true);
        secret.zeroize();
        let encrypted = encrypted?;
        Ok([DPAPI_MAGIC, &encrypted].concat())
    }

    fn unprotect_secret(vault_id: &str, mut blob: Vec<u8>) -> io::Result<Zeroizing<Vec<u8>>> {
        if !blob.starts_with(DPAPI_MAGIC) {
            blob.zeroize();
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid magic"));
        }
        let res = dpapi_apply(&mut blob[DPAPI_MAGIC.len()..], vault_id.as_bytes(), false);
        blob.zeroize();
        Ok(Zeroizing::new(res?))
    }

    fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, bytes)?;
        fs::rename(&tmp, path)?;
        Ok(())
    }

    fn handle_request(req: Request) -> Response {
        match req.action.as_str() {
            "ping" => Response {
                ok: true,
                available: Some(crate::windows_consent::is_available()),
                version: Some("0.1.0"),
                secret: None,
                error_key: None,
            },
            "enroll" => {
                if !is_valid_vault_id(&req.vault_id) {
                    return err("error.localSyncFormat");
                }
                let decoded = match URL_SAFE_NO_PAD.decode(req.secret.as_bytes()) {
                    Ok(bytes) if bytes.len() == 32 => Zeroizing::new(bytes),
                    _ => return err("passkey.failed"),
                };
                let hwnd = unsafe { GetForegroundWindow() } as isize;
                if let Err(code) = crate::windows_consent::verify(hwnd, req.arabic) {
                    return err(code);
                }
                let protected = match protect_secret(&req.vault_id, decoded.to_vec()) {
                    Ok(bytes) => bytes,
                    Err(_) => return err("passkey.failed"),
                };
                let Ok(path) = secret_file_path(&req.vault_id) else {
                    return err("passkey.failed");
                };
                if write_atomic(&path, &protected).is_err() {
                    return err("passkey.failed");
                }
                Response {
                    ok: true,
                    available: None,
                    version: None,
                    secret: None,
                    error_key: None,
                }
            }
            "unlock" => {
                if !is_valid_vault_id(&req.vault_id) {
                    return err("error.localSyncFormat");
                }
                let Ok(path) = secret_file_path(&req.vault_id) else {
                    return err("passkey.failed");
                };
                let Ok(blob) = fs::read(&path) else {
                    return err("passkey.failed");
                };
                let hwnd = unsafe { GetForegroundWindow() } as isize;
                if let Err(code) = crate::windows_consent::verify(hwnd, req.arabic) {
                    return err(code);
                }
                let Ok(secret) = unprotect_secret(&req.vault_id, blob) else {
                    return err("passkey.failed");
                };
                if secret.len() != 32 {
                    return err("passkey.failed");
                }
                Response {
                    ok: true,
                    available: None,
                    version: None,
                    secret: Some(URL_SAFE_NO_PAD.encode(secret.as_slice())),
                    error_key: None,
                }
            }
            "remove" => {
                if let Ok(path) = secret_file_path(&req.vault_id) {
                    let _ = fs::remove_file(path);
                }
                Response {
                    ok: true,
                    available: None,
                    version: None,
                    secret: None,
                    error_key: None,
                }
            }
            _ => err("error.unsupportedAction"),
        }
    }

    fn read_message(stdin: &mut impl Read) -> io::Result<Option<Request>> {
        let mut len_buf = [0u8; 4];
        match stdin.read_exact(&mut len_buf) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(e) => return Err(e),
        }
        let len = u32::from_le_bytes(len_buf) as usize;
        if len == 0 || len > MAX_MESSAGE_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid frame length"));
        }
        let mut body = Zeroizing::new(vec![0u8; len]);
        stdin.read_exact(body.as_mut_slice())?;
        let req = serde_json::from_slice::<Request>(&body)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid json"))?;
        Ok(Some(req))
    }

    fn write_message(stdout: &mut impl Write, resp: &Response) -> io::Result<()> {
        let payload = Zeroizing::new(
            serde_json::to_vec(resp)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "serialize failed"))?,
        );
        let len = u32::try_from(payload.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "response too large"))?;
        stdout.write_all(&len.to_le_bytes())?;
        stdout.write_all(&payload)?;
        stdout.flush()
    }

    pub fn main() {
        let mut stdin = io::stdin().lock();
        let mut stdout = io::stdout().lock();
        while let Ok(Some(req)) = read_message(&mut stdin) {
            let resp = handle_request(req);
            if write_message(&mut stdout, &resp).is_err() {
                break;
            }
        }
    }
}

#[cfg(windows)]
#[derive(Debug, Default, PartialEq, Eq)]
struct RegisterArgs {
    legacy_manifests: Vec<std::path::PathBuf>,
    extension_ids: Vec<String>,
}

/// Returns `None` when the process was not started with `--register` (normal
/// native messaging host mode), otherwise the parsed installer arguments.
#[cfg(windows)]
fn parse_register_args(args: &[std::ffi::OsString]) -> Option<Result<RegisterArgs, String>> {
    if !args.iter().skip(1).any(|arg| arg == "--register") {
        return None;
    }

    let mut parsed = RegisterArgs::default();
    let mut rest = args.iter().skip(1);
    while let Some(arg) = rest.next() {
        let mut value = |flag: &str| match rest.next() {
            Some(val) if !val.to_string_lossy().starts_with("--") => Ok(val.clone()),
            _ => Err(format!("{flag} requires a value")),
        };
        if arg == "--register" {
            continue;
        } else if arg == "--legacy-manifest" {
            match value("--legacy-manifest") {
                Ok(val) => parsed.legacy_manifests.push(std::path::PathBuf::from(val)),
                Err(err) => return Some(Err(err)),
            }
        } else if arg == "--extension-id" {
            let id = match value("--extension-id") {
                Ok(val) => val.to_string_lossy().into_owned(),
                Err(err) => return Some(Err(err)),
            };
            if registration::extension_origin(&id).is_none() {
                return Some(Err(format!(
                    "invalid --extension-id {id:?}: expected 32 letters a-p"
                )));
            }
            parsed.extension_ids.push(id);
        } else {
            return Some(Err(format!("unknown argument {:?}", arg.to_string_lossy())));
        }
    }
    Some(Ok(parsed))
}

/// Exit codes: 0 registered or pending (no valid extension ID yet),
/// 1 registration failed, 2 invalid arguments. Details are always written to
/// `registration-status.json` next to the canonical manifest.
#[cfg(windows)]
fn run_register_cli() -> Option<std::process::ExitCode> {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    let parsed = match parse_register_args(&args)? {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("hirz-native-host: {err}");
            return Some(std::process::ExitCode::from(2));
        }
    };

    let result = std::env::current_exe().and_then(|current_exe| {
        registration::register_for_installer(
            &current_exe,
            &parsed.legacy_manifests,
            &parsed.extension_ids,
        )
    });
    match &result {
        Ok(outcome) => eprintln!("hirz-native-host: {}", outcome.describe()),
        Err(err) => eprintln!("hirz-native-host: failed to register native messaging host: {err}"),
    }
    Some(std::process::ExitCode::from(registration::exit_code_for(
        &result,
    )))
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    if let Some(code) = run_register_cli() {
        return code;
    }
    host::main();
    std::process::ExitCode::SUCCESS
}

#[cfg(not(windows))]
fn main() {}

#[cfg(all(test, windows))]
mod register_cli_tests {
    use super::{RegisterArgs, parse_register_args};
    use std::{ffi::OsString, path::PathBuf};

    const ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    fn args(list: &[&str]) -> Vec<OsString> {
        std::iter::once("hirz-native-host.exe")
            .chain(list.iter().copied())
            .map(OsString::from)
            .collect()
    }

    #[test]
    fn host_mode_is_untouched_without_register_flag() {
        assert!(parse_register_args(&args(&[])).is_none());
        assert!(
            parse_register_args(&args(&[
                "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
            ]))
            .is_none()
        );
    }

    #[test]
    fn installer_flags_are_parsed() {
        let parsed = parse_register_args(&args(&[
            "--register",
            "--legacy-manifest",
            r"C:\Program Files\HirzPass\hirz-native-host.json",
            "--extension-id",
            ID,
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(
            parsed,
            RegisterArgs {
                legacy_manifests: vec![PathBuf::from(
                    r"C:\Program Files\HirzPass\hirz-native-host.json"
                )],
                extension_ids: vec![ID.to_string()],
            }
        );
        assert_eq!(
            parse_register_args(&args(&["--register"]))
                .unwrap()
                .unwrap(),
            RegisterArgs::default()
        );
    }

    #[test]
    fn malformed_register_arguments_are_rejected() {
        for bad in [
            &["--register", "--extension-id", "hirzpass"][..],
            &["--register", "--extension-id"][..],
            &["--register", "--legacy-manifest"][..],
            &["--register", "--legacy-manifest", "--extension-id", ID][..],
            &["--register", "--unknown"][..],
        ] {
            assert!(
                parse_register_args(&args(bad)).unwrap().is_err(),
                "{bad:?} must be rejected"
            );
        }
    }
}
