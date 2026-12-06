use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs::{self, OpenOptions},
    io::{self, Write},
    os::windows::ffi::OsStringExt,
    path::{Component, Path, PathBuf, Prefix},
};
use tauri::{Emitter, Manager, State, WebviewWindow};
use vault_desktop_store::{
    DesktopVault, StoreError,
    client::{ClientData, ClientSnapshot, ClientStore},
};
use windows::{
    Win32::{
        Foundation::{ERROR_CANCELLED, HWND as WIN_HWND},
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
        },
        UI::Shell::{
            Common::COMDLG_FILTERSPEC, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR,
            FOS_OVERWRITEPROMPT, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog,
            FileSaveDialog, IFileDialog, IFileOpenDialog, IFileSaveDialog, SIGDN_FILESYSPATH,
        },
    },
    core::{HRESULT, HSTRING, PCWSTR, PWSTR},
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::RemoteDesktop::{
        NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
    },
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{WM_NCDESTROY, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK},
    },
};
use zeroize::Zeroizing;

fn storage_error(error: impl std::fmt::Display) -> String {
    eprintln!("Hirz storage: {error}");
    "error.storageCanceled".into()
}

fn legacy_path() -> Result<PathBuf, String> {
    std::env::var_os("LOCALAPPDATA")
        .map(|base| PathBuf::from(base).join("Hirz"))
        .ok_or_else(|| "error.storageCanceled".into())
}

#[tauri::command]
fn open_website(address: &str) -> Result<(), &'static str> {
    let url = reqwest::Url::parse(address).map_err(|_| "error.generic")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("error.generic");
    }
    webbrowser::open(url.as_str()).map_err(|_| "error.generic")
}

#[tauri::command]
fn read_store(store: State<'_, ClientStore>) -> Result<ClientSnapshot, String> {
    store.read().map_err(storage_error)
}

#[tauri::command]
fn write_store(
    store: State<'_, ClientStore>,
    revision: u32,
    data: ClientData,
) -> Result<bool, String> {
    store.write(revision, data).map_err(storage_error)
}

#[tauri::command]
fn legacy_available(store: State<'_, ClientStore>) -> Result<bool, String> {
    if store.read().map_err(storage_error)?.legacy_migrated {
        return Ok(false);
    }
    legacy_path()?
        .join("vault.json")
        .try_exists()
        .map_err(storage_error)
}

#[tauri::command]
async fn legacy_backup(password: Vec<u8>) -> Result<String, String> {
    let password = Zeroizing::new(password);
    tauri::async_runtime::spawn_blocking(move || {
        let vault = DesktopVault::open(&legacy_path()?, &password).map_err(|error| match error {
            StoreError::Vault(cause) => cause.to_string(),
            _ => "error.legacyUnlock".to_owned(),
        })?;
        serde_json::to_string(&vault.verified_backup().map_err(storage_error)?)
            .map_err(storage_error)
    })
    .await
    .map_err(storage_error)?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HelloEnrollment {
    credential_id: String,
    protected: Vec<u8>,
    secret: Zeroizing<[u8; 32]>,
}

#[tauri::command]
async fn hello_enroll(
    window: WebviewWindow,
    store: State<'_, ClientStore>,
    profile_id: String,
    arabic: bool,
) -> Result<HelloEnrollment, &'static str> {
    let hwnd = window.hwnd().map_err(|_| "passkey.windowsUnavailable")?.0 as isize;
    let store = ClientStore(store.0.clone());
    tauri::async_runtime::spawn_blocking(move || {
        crate::windows_consent::verify(hwnd, arabic)?;
        let mut secret = Zeroizing::new([0; 32]);
        getrandom::fill(secret.as_mut_slice()).map_err(|_| "passkey.failed")?;
        let mut id = [0; 32];
        getrandom::fill(&mut id).map_err(|_| "passkey.failed")?;
        let credential_id = URL_SAFE_NO_PAD.encode(id);
        let protected = store
            .protect_hello_key(&profile_id, &credential_id, &secret)
            .map_err(|_| "passkey.failed")?;
        Ok(HelloEnrollment {
            credential_id,
            protected,
            secret,
        })
    })
    .await
    .map_err(|_| "passkey.failed")?
}

#[tauri::command]
async fn hello_assert(
    window: WebviewWindow,
    store: State<'_, ClientStore>,
    profile_id: String,
    credential_id: String,
    arabic: bool,
) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    let hwnd = window.hwnd().map_err(|_| "passkey.windowsUnavailable")?.0 as isize;
    let store = ClientStore(store.0.clone());
    tauri::async_runtime::spawn_blocking(move || {
        crate::windows_consent::verify(hwnd, arabic)?;
        store
            .open_hello_key(&profile_id, &credential_id)
            .map_err(|_| "passkey.failed")
    })
    .await
    .map_err(|_| "passkey.failed")?
}

#[tauri::command]
async fn verify_device(window: WebviewWindow, arabic: bool) -> Result<(), &'static str> {
    let hwnd = window.hwnd().map_err(|_| "passkey.windowsUnavailable")?.0 as isize;
    tauri::async_runtime::spawn_blocking(move || crate::windows_consent::verify(hwnd, arabic))
        .await
        .map_err(|_| "passkey.failed")?
}

#[tauri::command]
fn copy_secret(window: WebviewWindow, value: String, seconds: u64) -> Result<(), &'static str> {
    let value = Zeroizing::new(value);
    let hwnd = window.hwnd().map_err(|_| "clipboard.unavailable")?.0 as isize;
    crate::clipboard::copy(hwnd, value, seconds)
}

#[tauri::command]
fn clear_clipboard(window: WebviewWindow) -> Result<(), &'static str> {
    let hwnd = window.hwnd().map_err(|_| "clipboard.unavailable")?.0 as isize;
    crate::clipboard::clear(hwnd, None)
}

#[tauri::command]
fn set_capture_allowed(window: WebviewWindow, allowed: bool) -> Result<(), String> {
    window
        .set_content_protected(!allowed)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn sign_in_google() -> Result<String, &'static str> {
    use crate::google_oauth::{self, GoogleError};
    static SIGN_IN: std::sync::Mutex<()> = std::sync::Mutex::new(());

    tauri::async_runtime::spawn_blocking(|| {
        let _pending = SIGN_IN.try_lock().map_err(|_| "access.windowsGoogleBusy")?;
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "access.googleFailed")?;
        google_oauth::sign_in(&client, None)
            .map(|token| token.to_string())
            .map_err(|error| match error {
                GoogleError::MissingConfig => "access.windowsGoogleMissing",
                GoogleError::InvalidConfig => "access.windowsGoogleInvalid",
                GoogleError::Browser => "access.windowsGoogleBrowser",
                GoogleError::Canceled => "access.windowsGoogleCanceled",
                GoogleError::Timeout => "access.windowsGoogleTimeout",
                GoogleError::Failed => "access.googleFailed",
            })
    })
    .await
    .map_err(|_| "access.googleFailed")?
}

const MAX_BACKUP_BYTES: usize = 128 * 1024 * 1024;
const WINDOWS_DIR_KIND: &str = "windows-dir";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowsBackupDirectory {
    kind: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChooseBackupDirectoryResult {
    canceled: bool,
    directory: Option<WindowsBackupDirectory>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupPermissionResult {
    state: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WriteDeviceBackupResult {
    ok: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveBackupResult {
    canceled: bool,
}

struct ComApartment;

impl ComApartment {
    fn initialize() -> Result<Self, &'static str> {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        if hr.is_ok() {
            Ok(Self)
        } else {
            Err("backup.deviceFailed")
        }
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct CoTaskStr(PWSTR);

impl Drop for CoTaskStr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CoTaskMemFree(Some(self.0.0.cast())) };
        }
    }
}

fn random_bytes<const N: usize>() -> Result<[u8; N], &'static str> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| "backup.deviceFailed")?;
    Ok(bytes)
}

fn random_uuid() -> Result<String, &'static str> {
    let mut bytes = random_bytes::<16>()?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    ))
}

fn random_hex() -> Result<String, &'static str> {
    let bytes = random_bytes::<16>()?;
    let mut out = String::with_capacity(32);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

fn shell_dialog_path(dialog: &IFileDialog, hwnd: isize) -> Result<Option<PathBuf>, &'static str> {
    match unsafe { dialog.Show(Some(WIN_HWND(hwnd as *mut _))) } {
        Ok(()) => {}
        Err(error) if error.code() == HRESULT::from_win32(ERROR_CANCELLED.0) => return Ok(None),
        Err(_) => return Err("backup.deviceFailed"),
    }
    let item = unsafe { dialog.GetResult() }.map_err(|_| "backup.deviceFailed")?;
    let raw = CoTaskStr(
        unsafe { item.GetDisplayName(SIGDN_FILESYSPATH) }.map_err(|_| "backup.deviceFailed")?,
    );
    if raw.0.is_null() {
        return Err("backup.deviceFailed");
    }
    let wide = unsafe { raw.0.as_wide() };
    Ok(Some(PathBuf::from(OsString::from_wide(wide))))
}

fn run_sta<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    std::thread::spawn(move || {
        let _com = ComApartment::initialize()?;
        task()
    })
    .join()
    .map_err(|_| "backup.deviceFailed")?
}

fn validate_backup_directory(directory: &WindowsBackupDirectory) -> Result<PathBuf, &'static str> {
    if directory.kind != WINDOWS_DIR_KIND
        || directory.path.is_empty()
        || directory.path.contains('\0')
    {
        return Err("backup.devicePermission");
    }
    let path = PathBuf::from(&directory.path);
    let mut components = path.components();
    if !path.is_absolute()
        || !matches!(
            components.next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
        )
        || !matches!(components.next(), Some(Component::RootDir))
        || components.any(|component| matches!(component, Component::ParentDir))
    {
        return Err("backup.devicePermission");
    }
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return Err("backup.devicePermission");
    };
    if !name.starts_with("Hirz-") || name.len() <= 5 {
        return Err("backup.devicePermission");
    }
    let meta = fs::symlink_metadata(&path).map_err(|_| "backup.devicePermission")?;
    if !meta.is_dir() {
        return Err("backup.devicePermission");
    }
    Ok(path)
}

fn is_directory_writable(dir: &Path) -> bool {
    let Ok(token) = random_hex() else {
        return false;
    };
    let probe = dir.join(format!(".hirz-check-{token}.tmp"));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn atomic_write_file(destination: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    let temp_path = destination.with_file_name(format!(".hirz-{}.tmp", random_hex()?));
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|_| "backup.deviceFailed")?;
    let result = (|| -> io::Result<()> {
        output.write_all(bytes)?;
        output.sync_all()?;
        drop(output);
        fs::rename(&temp_path, destination)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
        return Err("backup.deviceFailed");
    }
    Ok(())
}

fn safe_backup_name(name: &str) -> Result<String, &'static str> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    if !base.starts_with("hirz-")
        || !base.ends_with(".json")
        || base.len() > 128
        || base.contains("..")
        || !base
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("backup.deviceFailed");
    }
    Ok(base.to_owned())
}

#[tauri::command]
async fn choose_backup_directory(
    window: WebviewWindow,
) -> Result<ChooseBackupDirectoryResult, &'static str> {
    let hwnd = window.hwnd().map_err(|_| "backup.deviceFailed")?.0 as isize;
    tauri::async_runtime::spawn_blocking(move || {
        run_sta(move || {
            let dialog: IFileOpenDialog =
                unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER) }
                    .map_err(|_| "backup.deviceFailed")?;
            let options = unsafe { dialog.GetOptions() }.map_err(|_| "backup.deviceFailed")?;
            unsafe {
                dialog.SetOptions(
                    options
                        | FOS_PICKFOLDERS
                        | FOS_FORCEFILESYSTEM
                        | FOS_PATHMUSTEXIST
                        | FOS_NOCHANGEDIR,
                )
            }
            .map_err(|_| "backup.deviceFailed")?;
            let Some(parent) = shell_dialog_path(&dialog.into(), hwnd)? else {
                return Ok(ChooseBackupDirectoryResult {
                    canceled: true,
                    directory: None,
                });
            };
            let parent_meta = fs::metadata(&parent).map_err(|_| "backup.deviceFailed")?;
            if !parent_meta.is_dir() {
                return Err("backup.deviceFailed");
            }
            let target = parent.join(format!("Hirz-{}", random_uuid()?));
            fs::create_dir(&target).map_err(|_| "backup.deviceFailed")?;
            let path = target
                .into_os_string()
                .into_string()
                .map_err(|_| "backup.deviceFailed")?;
            Ok(ChooseBackupDirectoryResult {
                canceled: false,
                directory: Some(WindowsBackupDirectory {
                    kind: WINDOWS_DIR_KIND.to_owned(),
                    path,
                }),
            })
        })
    })
    .await
    .map_err(|_| "backup.deviceFailed")?
}

#[tauri::command]
async fn backup_directory_permission(
    directory: WindowsBackupDirectory,
) -> Result<BackupPermissionResult, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = match validate_backup_directory(&directory) {
            Ok(path) if is_directory_writable(&path) => "granted",
            _ => "prompt",
        };
        Ok(BackupPermissionResult { state })
    })
    .await
    .map_err(|_| "backup.deviceFailed")?
}

#[tauri::command]
async fn write_device_backup(
    directory: WindowsBackupDirectory,
    file_name: String,
    encrypted: String,
) -> Result<WriteDeviceBackupResult, &'static str> {
    if file_name != "hirz-backup-1.json" && file_name != "hirz-backup-2.json" {
        return Err("backup.deviceFailed");
    }
    if encrypted.len() > MAX_BACKUP_BYTES {
        return Err("error.backupTooLarge");
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = validate_backup_directory(&directory)?;
        atomic_write_file(&dir.join(&file_name), encrypted.as_bytes())?;
        Ok(WriteDeviceBackupResult { ok: true })
    })
    .await
    .map_err(|_| "backup.deviceFailed")?
}

#[tauri::command]
async fn save_backup(
    window: WebviewWindow,
    name: String,
    encrypted: String,
) -> Result<SaveBackupResult, &'static str> {
    let safe_name = safe_backup_name(&name)?;
    if encrypted.len() > MAX_BACKUP_BYTES {
        return Err("error.backupTooLarge");
    }
    let hwnd = window.hwnd().map_err(|_| "backup.deviceFailed")?.0 as isize;
    tauri::async_runtime::spawn_blocking(move || {
        let destination = run_sta(move || {
            let dialog: IFileSaveDialog =
                unsafe { CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER) }
                    .map_err(|_| "backup.deviceFailed")?;
            let options = unsafe { dialog.GetOptions() }.map_err(|_| "backup.deviceFailed")?;
            unsafe {
                dialog.SetOptions(
                    options
                        | FOS_OVERWRITEPROMPT
                        | FOS_FORCEFILESYSTEM
                        | FOS_PATHMUSTEXIST
                        | FOS_NOCHANGEDIR,
                )
            }
            .map_err(|_| "backup.deviceFailed")?;
            let filter_name = HSTRING::from("JSON (*.json)");
            let filter_spec = HSTRING::from("*.json");
            let filters = [COMDLG_FILTERSPEC {
                pszName: PCWSTR(filter_name.as_ptr()),
                pszSpec: PCWSTR(filter_spec.as_ptr()),
            }];
            unsafe { dialog.SetFileTypes(&filters) }.map_err(|_| "backup.deviceFailed")?;
            unsafe { dialog.SetDefaultExtension(&HSTRING::from("json")) }
                .map_err(|_| "backup.deviceFailed")?;
            unsafe { dialog.SetFileName(&HSTRING::from(safe_name.as_str())) }
                .map_err(|_| "backup.deviceFailed")?;
            shell_dialog_path(&dialog.into(), hwnd)
        })?;
        let Some(path) = destination else {
            return Ok(SaveBackupResult { canceled: true });
        };
        atomic_write_file(&path, encrypted.as_bytes())?;
        Ok(SaveBackupResult { canceled: false })
    })
    .await
    .map_err(|_| "backup.deviceFailed")?
}

const SESSION_SUBCLASS: usize = 1;

unsafe extern "system" fn session_notification(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    if message == WM_WTSSESSION_CHANGE && wparam == WTS_SESSION_LOCK as usize {
        let _ = crate::clipboard::clear(hwnd as isize, None);
        // The registration owns this handle until WM_NCDESTROY on the window thread.
        let app = unsafe { &*(data as *const tauri::AppHandle) };
        let _ = app.emit_to("main", "hirz-session-lock", ());
    }
    if message == WM_NCDESTROY {
        let _ = crate::clipboard::clear(hwnd as isize, None);
        unsafe {
            WTSUnRegisterSessionNotification(hwnd);
            RemoveWindowSubclass(hwnd, Some(session_notification), id);
            drop(Box::from_raw(data as *mut tauri::AppHandle));
        }
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

fn install_session_lock(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    let hwnd = window.hwnd()?.0 as HWND;
    let app = Box::into_raw(Box::new(window.app_handle().clone()));
    // Registration and callbacks run on the thread that owns this window.
    unsafe {
        if WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) == 0 {
            drop(Box::from_raw(app));
            return Err(io::Error::last_os_error().into());
        }
        if SetWindowSubclass(
            hwnd,
            Some(session_notification),
            SESSION_SUBCLASS,
            app as usize,
        ) == 0
        {
            WTSUnRegisterSessionNotification(hwnd);
            drop(Box::from_raw(app));
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let path = app.path().app_local_data_dir()?.join("vault-store");
            app.manage(ClientStore(path));
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
            if let Some(icon) = app.default_window_icon() {
                window.set_icon(icon.clone())?;
            }
            install_session_lock(&window)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_website,
            read_store,
            write_store,
            legacy_available,
            legacy_backup,
            hello_enroll,
            hello_assert,
            verify_device,
            copy_secret,
            clear_clipboard,
            set_capture_allowed,
            sign_in_google,
            choose_backup_directory,
            backup_directory_permission,
            write_device_backup,
            save_backup,
        ])
        .run(tauri::generate_context!())
        .expect("could not start Hirz");
}
