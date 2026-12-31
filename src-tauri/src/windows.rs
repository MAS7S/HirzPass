use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs::{self, OpenOptions},
    io::{self, Write},
    os::windows::ffi::OsStringExt,
    os::windows::fs::MetadataExt,
    path::{Component, Path, PathBuf, Prefix},
    sync::{
        Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::{Emitter, Manager, State, WebviewWindow};
use vault_desktop_store::{
    DesktopVault, StoreError,
    client::{ClientData, strip_verbatim_prefix},
};
use windows::{
    Win32::{
        Foundation::{ERROR_CANCELLED, HWND as WIN_HWND},
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IBindCtx,
        },
        UI::Shell::{
            Common::COMDLG_FILTERSPEC, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR,
            FOS_OVERWRITEPROMPT, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog,
            FileSaveDialog, IFileDialog, IFileOpenDialog, IFileSaveDialog, IShellItem,
            SHCreateItemFromParsingName, SIGDN_FILESYSPATH,
        },
    },
    core::{HRESULT, HSTRING, PCWSTR, PWSTR},
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::{
        LibraryLoader::GetModuleHandleW,
        RemoteDesktop::{
            NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification,
            WTSUnRegisterSessionNotification,
        },
    },
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, ShellExecuteW},
        WindowsAndMessaging::{
            GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, ICON_BIG, ICON_SMALL,
            IDI_APPLICATION, IMAGE_ICON, IsIconic, KillTimer, LR_DEFAULTCOLOR, LoadImageW,
            SIZE_MINIMIZED, SM_CXICON, SM_CXSMICON, SW_SHOWNORMAL, SendMessageW, SetTimer,
            WA_INACTIVE, WM_ACTIVATE, WM_NCDESTROY, WM_SETICON, WM_SIZE, WM_TIMER,
            WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
        },
    },
};
use zeroize::Zeroizing;

use crate::{
    store::{Saved, SharedStore, StoreView},
    windows_hello::HelloEnrollment,
};

#[allow(dead_code)]
#[path = "../../crates/hirz-native-host/src/registration.rs"]
mod native_registration;

struct AppDataDir(PathBuf);

static SESSION_LOCKED: AtomicBool = AtomicBool::new(false);

fn ensure_session_unlocked() -> Result<(), &'static str> {
    if SESSION_LOCKED.load(Ordering::SeqCst) {
        return Err("passkey.windowsUnavailable");
    }
    Ok(())
}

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

/// Windows finds Chrome by its registered name. The page cannot choose what is opened.
#[tauri::command]
fn open_chrome() -> Result<(), &'static str> {
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (operation, file) = (wide("open"), wide("chrome.exe"));
    // SAFETY: both strings end with a zero and live until the call returns.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // Windows reports success with a value above 32.
    if result as isize > 32 {
        Ok(())
    } else {
        Err("error.generic")
    }
}

// The vaults can be large, so none of this runs on the main thread, which also moves and draws the window.

/// The vaults, or nothing when the page already has the state `known`. Without `whole` their records stay out.
#[tauri::command]
async fn read_store(
    store: State<'_, SharedStore>,
    known: Option<String>,
    whole: bool,
) -> Result<Option<StoreView>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.view(known.as_deref(), whole))
        .await
        .map_err(storage_error)?
        .map_err(storage_error)
}

#[tauri::command]
async fn write_store(
    store: State<'_, SharedStore>,
    revision: u32,
    data: ClientData,
) -> Result<Option<Saved>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.save(revision, data))
        .await
        .map_err(storage_error)?
        .map_err(|error| match error {
            StoreError::Busy => "storage.busy".into(),
            error => storage_error(error),
        })
}

#[tauri::command]
async fn legacy_available(store: State<'_, SharedStore>) -> Result<bool, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Almost nobody has this file, and looking for it is much faster than reading the vaults.
        if !legacy_path()?.join("vault.json").try_exists().map_err(storage_error)? {
            return Ok(false);
        }
        Ok(!store.with(|file| file.read()).map_err(storage_error)?.legacy_migrated)
    })
    .await
    .map_err(storage_error)?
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

#[tauri::command]
async fn hello_enroll(
    window: WebviewWindow,
    store: State<'_, SharedStore>,
    profile_id: String,
    arabic: bool,
) -> Result<HelloEnrollment, &'static str> {
    ensure_session_unlocked()?;
    let hwnd = window.hwnd().map_err(|_| "passkey.windowsUnavailable")?.0 as isize;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        ensure_session_unlocked()?;
        crate::windows_hello::enroll(&store, hwnd, &profile_id, arabic)
    })
    .await
    .map_err(|_| "passkey.failed")?
}

#[tauri::command]
async fn hello_assert(
    window: WebviewWindow,
    store: State<'_, SharedStore>,
    profile_id: String,
    credential_id: String,
    arabic: bool,
) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    ensure_session_unlocked()?;
    let hwnd = window.hwnd().map_err(|_| "passkey.windowsUnavailable")?.0 as isize;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        ensure_session_unlocked()?;
        crate::windows_hello::open(&store, hwnd, &profile_id, &credential_id, arabic, || {
            // From now on the page may read the items. Before, its long turn could hold back the prompt.
            let _ = window.emit_to("main", "hirz-hello-asks", &profile_id);
        })
    })
    .await
    .map_err(|_| "passkey.failed")?
}

#[tauri::command]
async fn hello_remove(
    store: State<'_, SharedStore>,
    profile_id: String,
    credential_id: Option<String>,
) -> Result<(), &'static str> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::windows_hello::remove(&store, &profile_id, credential_id.as_deref())
    })
    .await
    .map_err(|_| "passkey.failed")?
}

#[tauri::command]
async fn verify_device(window: WebviewWindow, arabic: bool) -> Result<(), &'static str> {
    ensure_session_unlocked()?;
    let hwnd = window.hwnd().map_err(|_| "passkey.windowsUnavailable")?.0 as isize;
    tauri::async_runtime::spawn_blocking(move || {
        ensure_session_unlocked()?;
        crate::windows_consent::verify(hwnd, arabic)
    })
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

/// The browser page of a sign-in that waits for the app's own checks, with its small window.
struct WaitingSignIn {
    page: crate::google_oauth::Page,
    window: Option<crate::sign_in_window::SmallWindow>,
    arabic: bool,
}

/// The number of the newest sign-in, and its page once Google has answered. An older sign-in never counts.
static SIGN_IN: Mutex<(u64, Option<WaitingSignIn>)> = Mutex::new((0, None));

fn sign_in_state() -> MutexGuard<'static, (u64, Option<WaitingSignIn>)> {
    SIGN_IN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Returns Google's token. The page in the browser waits until `finish_google_sign_in`.
#[tauri::command]
async fn sign_in_google(window: WebviewWindow, arabic: bool) -> Result<String, &'static str> {
    use crate::google_oauth::{self, GoogleError};

    let app = window.hwnd().map_err(|_| "access.googleFailed")?.0 as isize;
    let (mine, older) = {
        let mut state = sign_in_state();
        state.0 += 1;
        (state.0, state.1.take())
    };
    tauri::async_runtime::spawn_blocking(move || {
        drop(older); // Its page says that this sign-in did not work.
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "access.googleFailed")?;
        let mut browser =
            crate::sign_in_window::SignInBrowser::new(app, arabic, move || sign_in_state().0 == mine);
        let (token, page) =
            google_oauth::sign_in(&client, None, &mut browser).map_err(|error| match error {
                GoogleError::MissingConfig => "access.windowsGoogleMissing",
                GoogleError::InvalidConfig => "access.windowsGoogleInvalid",
                GoogleError::Browser => "access.windowsGoogleBrowser",
                GoogleError::Canceled => "access.windowsGoogleCanceled",
                GoogleError::Timeout => "access.windowsGoogleTimeout",
                GoogleError::Failed => "access.googleFailed",
            })?;
        let mut state = sign_in_state();
        if state.0 != mine {
            return Err("access.windowsGoogleCanceled");
        }
        state.1 = Some(WaitingSignIn { page, window: browser.window, arabic });
        Ok(token.to_string())
    })
    .await
    .map_err(|_| "access.googleFailed")?
}

/// Tells the browser page how the sign-in ended. Only a sign-in that the user started here, that passed the checks of
/// `sign_in_google` and that the app accepted brings the window back.
#[tauri::command]
fn finish_google_sign_in(window: WebviewWindow, signed_in: bool) -> Result<(), &'static str> {
    let Some(waiting) = sign_in_state().1.take() else {
        return Ok(());
    };
    let app = window.hwnd().map_err(|_| "access.googleFailed")?.0 as isize;
    std::thread::spawn(move || {
        waiting.page.finish(signed_in);
        if signed_in {
            if let Some(small) = &waiting.window {
                small.close(crate::google_oauth::signed_in_title(waiting.arabic));
            }
            crate::sign_in_window::bring_back(app);
        }
    });
    Ok(())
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
        Err(error) if error.code() == HRESULT::from_components(1, 7, ERROR_CANCELLED.0) => return Ok(None),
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

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

fn reject_reparse_ancestors(
    path: &Path,
    require_leaf_exists: bool,
    err: &'static str,
) -> Result<(), &'static str> {
    let mut acc = PathBuf::new();
    let components: Vec<Component<'_>> = path.components().collect();
    for (idx, component) in components.iter().enumerate() {
        match component {
            Component::ParentDir | Component::CurDir => return Err(err),
            Component::Prefix(_) | Component::RootDir => {
                acc.push(component.as_os_str());
            }
            Component::Normal(part) => {
                acc.push(part);
                let is_last = idx + 1 == components.len();
                match fs::symlink_metadata(&acc) {
                    Ok(meta) => {
                        if is_reparse_or_symlink(&meta) {
                            return Err(err);
                        }
                        if !is_last && !meta.is_dir() {
                            return Err(err);
                        }
                    }
                    Err(error)
                        if !require_leaf_exists
                            && is_last
                            && error.kind() == io::ErrorKind::NotFound => {}
                    Err(_) => return Err(err),
                }
            }
        }
    }
    Ok(())
}

fn canonical_normal_path(path: &Path) -> Result<PathBuf, &'static str> {
    if let Ok(canonical) = fs::canonicalize(path) {
        return Ok(strip_verbatim_prefix(canonical));
    }
    let mut tail: Vec<OsString> = Vec::new();
    let mut probe = path.to_path_buf();
    while !probe.exists() {
        let Some(name) = probe.file_name() else {
            return Err("backup.devicePermission");
        };
        tail.push(name.to_os_string());
        if !probe.pop() {
            return Err("backup.devicePermission");
        }
    }
    let mut resolved = strip_verbatim_prefix(
        fs::canonicalize(&probe).map_err(|_| "backup.devicePermission")?,
    );
    for segment in tail.into_iter().rev() {
        resolved.push(segment);
    }
    Ok(resolved)
}

fn path_starts_with_case_insensitive(candidate: &Path, prefix: &Path) -> bool {
    let mut cand_comps = candidate.components();
    for prefix_comp in prefix.components() {
        let Some(cand_comp) = cand_comps.next() else {
            return false;
        };
        if cand_comp.as_os_str().to_string_lossy().to_lowercase()
            != prefix_comp.as_os_str().to_string_lossy().to_lowercase()
        {
            return false;
        }
    }
    true
}

fn is_inside_app_data_dir(candidate: &Path, app_data_dir: &Path) -> Result<bool, &'static str> {
    let cand_norm = canonical_normal_path(candidate)?;
    let app_norm = canonical_normal_path(app_data_dir)?;
    Ok(path_starts_with_case_insensitive(&cand_norm, &app_norm))
}

fn validate_backup_directory_path(
    path: &Path,
    app_data_dir: &Path,
) -> Result<PathBuf, &'static str> {
    let mut components = path.components();
    if !path.is_absolute()
        || !matches!(
            components.next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
        )
        || !matches!(components.next(), Some(Component::RootDir))
        || components.any(|component| matches!(component, Component::ParentDir | Component::CurDir))
    {
        return Err("backup.devicePermission");
    }
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return Err("backup.devicePermission");
    };
    if !name.starts_with("Hirz-") || name.len() <= 5 {
        return Err("backup.devicePermission");
    }
    reject_reparse_ancestors(path, true, "backup.devicePermission")?;
    let meta = fs::symlink_metadata(path).map_err(|_| "backup.devicePermission")?;
    if !meta.is_dir() || is_reparse_or_symlink(&meta) {
        return Err("backup.devicePermission");
    }
    if is_inside_app_data_dir(path, app_data_dir)? {
        return Err("backup.devicePermission");
    }
    Ok(path.to_path_buf())
}

fn validate_backup_directory(
    directory: &WindowsBackupDirectory,
    app_data_dir: &Path,
) -> Result<PathBuf, &'static str> {
    if directory.kind != WINDOWS_DIR_KIND
        || directory.path.is_empty()
        || directory.path.contains('\0')
    {
        return Err("backup.devicePermission");
    }
    validate_backup_directory_path(Path::new(&directory.path), app_data_dir)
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
    if bytes.len() > MAX_BACKUP_BYTES {
        return Err("error.backupTooLarge");
    }
    let Some(parent) = destination.parent() else {
        return Err("backup.deviceFailed");
    };
    let Some(file_name) = destination.file_name().and_then(|value| value.to_str()) else {
        return Err("backup.deviceFailed");
    };
    if file_name.is_empty() || file_name.contains(['/', '\\', '\0']) {
        return Err("backup.deviceFailed");
    }
    reject_reparse_ancestors(destination, false, "backup.deviceFailed")?;
    let parent_meta = fs::symlink_metadata(parent).map_err(|_| "backup.deviceFailed")?;
    if !parent_meta.is_dir() || is_reparse_or_symlink(&parent_meta) {
        return Err("backup.deviceFailed");
    }
    match fs::symlink_metadata(destination) {
        Ok(meta) => {
            if !meta.is_file() || is_reparse_or_symlink(&meta) {
                return Err("backup.deviceFailed");
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err("backup.deviceFailed"),
    }
    let temp_path = destination.with_file_name(format!(".hirz-{}.tmp", random_hex()?));
    let result = (|| -> io::Result<()> {
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        output.write_all(bytes)?;
        output.sync_all()?;
        drop(output);
        if let Ok(meta) = fs::symlink_metadata(destination)
            && (!meta.is_file() || is_reparse_or_symlink(&meta))
        {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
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
    if name.is_empty()
        || name.len() > 128
        || name.contains(['/', '\\', ':', '\0'])
        || name.contains("..")
        || !name.starts_with("hirz-")
        || !name.ends_with(".json")
        || name == "hirz-.json"
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("backup.deviceFailed");
    }
    Ok(name.to_owned())
}

#[tauri::command]
async fn choose_backup_directory(
    window: WebviewWindow,
    store: State<'_, SharedStore>,
    app_data_dir: State<'_, AppDataDir>,
    initial_path: Option<String>,
    create_subfolder: Option<bool>,
) -> Result<ChooseBackupDirectoryResult, &'static str> {
    let hwnd = window.hwnd().map_err(|_| "backup.deviceFailed")?.0 as isize;
    let store = store.inner().clone();
    let app_data_dir = app_data_dir.0.clone();
    let create_subfolder = create_subfolder.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let app_dir_for_dialog = app_data_dir.clone();
        let selected = run_sta(move || {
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
            if let Some(initial) = initial_path.as_deref()
                && !initial.is_empty()
                && !initial.contains('\0')
            {
                let mut probe = Path::new(initial);
                if !probe.is_dir()
                    && let Some(parent) = probe.parent()
                {
                    probe = parent;
                }
                if probe.is_dir()
                    && reject_reparse_ancestors(probe, true, "backup.deviceFailed").is_ok()
                    && !is_inside_app_data_dir(probe, &app_dir_for_dialog).unwrap_or(true)
                    && let Some(probe_str) = probe.to_str()
                    && let Ok(item) = unsafe {
                        SHCreateItemFromParsingName::<_, _, IShellItem>(
                            &HSTRING::from(probe_str),
                            None::<&IBindCtx>,
                        )
                    }
                {
                    let _ = unsafe { dialog.SetFolder(&item) };
                }
            }
            shell_dialog_path(&dialog.into(), hwnd)
        })?;
        let Some(parent) = selected else {
            return Ok(ChooseBackupDirectoryResult {
                canceled: true,
                directory: None,
            });
        };
        reject_reparse_ancestors(&parent, true, "backup.deviceFailed")?;
        let parent_meta = fs::symlink_metadata(&parent).map_err(|_| "backup.deviceFailed")?;
        if !parent_meta.is_dir() || is_reparse_or_symlink(&parent_meta) {
            return Err("backup.deviceFailed");
        }
        if is_inside_app_data_dir(&parent, &app_data_dir).map_err(|_| "backup.deviceFailed")? {
            return Err("backup.deviceFailed");
        }
        let target = if !create_subfolder
            && parent
                .file_name()
                .and_then(|value| value.to_str())
                .is_some_and(|name| name.starts_with("Hirz-") && name.len() > 5)
        {
            parent
        } else {
            let sub = parent.join(format!("Hirz-{}", random_uuid()?));
            fs::create_dir(&sub).map_err(|_| "backup.deviceFailed")?;
            sub
        };
        let validated =
            validate_backup_directory_path(&target, &app_data_dir).map_err(|_| "backup.deviceFailed")?;
        store
            .with(|file| file.pin_backup_directory(&validated))
            .map_err(|_| "backup.deviceFailed")?;
        let path = validated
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
    .await
    .map_err(|_| "backup.deviceFailed")?
}

#[tauri::command]
async fn backup_directory_permission(
    store: State<'_, SharedStore>,
    app_data_dir: State<'_, AppDataDir>,
    directory: WindowsBackupDirectory,
) -> Result<BackupPermissionResult, &'static str> {
    let store = store.inner().clone();
    let app_data_dir = app_data_dir.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = match validate_backup_directory(&directory, &app_data_dir) {
            Ok(path)
                if store.with(|file| file.is_backup_directory_pinned(&path)).unwrap_or(false)
                    && is_directory_writable(&path) =>
            {
                "granted"
            }
            _ => "prompt",
        };
        Ok(BackupPermissionResult { state })
    })
    .await
    .map_err(|_| "backup.deviceFailed")?
}

#[tauri::command]
async fn write_device_backup(
    store: State<'_, SharedStore>,
    app_data_dir: State<'_, AppDataDir>,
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
    let store = store.inner().clone();
    let app_data_dir = app_data_dir.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let dir = validate_backup_directory(&directory, &app_data_dir)?;
        if !store
            .with(|file| file.is_backup_directory_pinned(&dir))
            .map_err(|_| "backup.devicePermission")?
        {
            return Err("backup.devicePermission");
        }
        atomic_write_file(&dir.join(&file_name), encrypted.as_bytes())?;
        Ok(WriteDeviceBackupResult { ok: true })
    })
    .await
    .map_err(|_| "backup.deviceFailed")?
}

#[tauri::command]
async fn save_backup(
    window: WebviewWindow,
    app_data_dir: State<'_, AppDataDir>,
    name: String,
    encrypted: String,
) -> Result<SaveBackupResult, &'static str> {
    let safe_name = safe_backup_name(&name)?;
    if encrypted.len() > MAX_BACKUP_BYTES {
        return Err("error.backupTooLarge");
    }
    let hwnd = window.hwnd().map_err(|_| "backup.deviceFailed")?.0 as isize;
    let app_data_dir = app_data_dir.0.clone();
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
        reject_reparse_ancestors(&path, false, "backup.deviceFailed")?;
        if is_inside_app_data_dir(&path, &app_data_dir).map_err(|_| "backup.deviceFailed")? {
            return Err("backup.deviceFailed");
        }
        atomic_write_file(&path, encrypted.as_bytes())?;
        Ok(SaveBackupResult { canceled: false })
    })
    .await
    .map_err(|_| "backup.deviceFailed")?
}

const SESSION_SUBCLASS: usize = 1;
const AWAY_TIMER: usize = 0x4852;
/// A screenshot tool, a notification or a short look at another window takes less than this.
const AWAY_AFTER: std::time::Duration = std::time::Duration::from_secs(10);
/// Since when another program is in front. Nothing while HirzPass is.
static AWAY_SINCE: Mutex<Option<std::time::Instant>> = Mutex::new(None);

/// Whether the user has really left. `here` means that the app or one of its own dialogs is in front.
fn has_left(since: &mut Option<std::time::Instant>, now: std::time::Instant, here: bool) -> bool {
    if here {
        *since = Some(now);
        return false;
    }
    now.duration_since(*since.get_or_insert(now)) >= AWAY_AFTER
}

fn is_app_in_front(hwnd: HWND) -> bool {
    let mut process = 0;
    // SAFETY: Windows checks both handles, and `process` lives through the call.
    unsafe {
        GetWindowThreadProcessId(GetForegroundWindow(), &mut process);
        IsIconic(hwnd) == 0 && process == std::process::id()
    }
}

/// Tells the page that the user has left: at once when the window is minimized, or after a while in another program. It
/// repeats until the user is back, because the page can be waiting for an answer from Windows Hello or Google.
fn watch_leaving(app: &tauri::AppHandle, hwnd: HWND, message: u32, wparam: WPARAM) -> bool {
    let mut since = AWAY_SINCE.lock().unwrap_or_else(PoisonError::into_inner);
    if message == WM_ACTIVATE {
        let inactive = (wparam & 0xffff) as u32 == WA_INACTIVE;
        *since = inactive.then(std::time::Instant::now);
        // SAFETY: this runs on the thread that owns the window.
        unsafe {
            if inactive {
                SetTimer(hwnd, AWAY_TIMER, 1000, None);
            } else {
                KillTimer(hwnd, AWAY_TIMER);
            }
        }
    } else if message == WM_SIZE && wparam == SIZE_MINIMIZED as usize {
        drop(since);
        let _ = app.emit_to("main", "hirz-left", ());
    } else if message == WM_TIMER && wparam == AWAY_TIMER {
        let left = has_left(&mut since, std::time::Instant::now(), is_app_in_front(hwnd));
        drop(since); // Sending can bring new messages to this window.
        if left {
            let _ = app.emit_to("main", "hirz-left", ());
        }
        return true;
    }
    false
}

unsafe extern "system" fn session_notification(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    // The registration owns this handle until WM_NCDESTROY on the window thread.
    if watch_leaving(unsafe { &*(data as *const tauri::AppHandle) }, hwnd, message, wparam) {
        return 0;
    }
    if message == WM_WTSSESSION_CHANGE {
        // The registration owns this handle until WM_NCDESTROY on the window thread.
        let app = unsafe { &*(data as *const tauri::AppHandle) };
        if wparam == WTS_SESSION_LOCK as usize {
            SESSION_LOCKED.store(true, Ordering::SeqCst);
            let _ = crate::clipboard::clear(hwnd as isize, None);
            let _ = app.emit_to("main", "hirz-session-lock", ());
        } else if wparam == WTS_SESSION_UNLOCK as usize {
            SESSION_LOCKED.store(false, Ordering::SeqCst);
            let _ = app.emit_to("main", "hirz-session-unlock", ());
        }
    }
    if message == WM_NCDESTROY {
        let _ = crate::clipboard::clear(hwnd as isize, None);
        unsafe {
            KillTimer(hwnd, AWAY_TIMER);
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

/// Gives the title bar and the taskbar the icon layer drawn for their own size.
/// Tauri sets one large layer for both, and Windows shrinks it badly in the title bar.
fn set_window_icons(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    let hwnd = window.hwnd()?.0 as HWND;
    for (kind, metric) in [(ICON_SMALL, SM_CXSMICON), (ICON_BIG, SM_CXICON)] {
        // tauri-build stores icon.ico under the number of IDI_APPLICATION. The window keeps
        // using both icons, so they are never destroyed.
        unsafe {
            let size = GetSystemMetrics(metric);
            let icon = LoadImageW(
                GetModuleHandleW(std::ptr::null()),
                IDI_APPLICATION,
                IMAGE_ICON,
                size,
                size,
                LR_DEFAULTCOLOR,
            );
            if icon.is_null() {
                return Err(io::Error::last_os_error().into());
            }
            SendMessageW(hwnd, WM_SETICON, kind as WPARAM, icon as LPARAM);
        }
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let app_data_dir = app.path().app_local_data_dir()?;
            app.manage(AppDataDir(app_data_dir.clone()));
            app.manage(SharedStore::new(app_data_dir.join("vault-store")));
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
            set_window_icons(&window)?;
            install_session_lock(&window)?;
            // Never fails startup; only repairs a registration this installation owns.
            match native_registration::ensure_registered_for_current_app() {
                Ok(outcome) => eprintln!("Hirz native messaging: {}", outcome.describe()),
                Err(err) => eprintln!("Hirz native messaging registration failed: {err}"),
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_website,
            open_chrome,
            read_store,
            write_store,
            legacy_available,
            legacy_backup,
            hello_enroll,
            hello_assert,
            hello_remove,
            verify_device,
            copy_secret,
            clear_clipboard,
            set_capture_allowed,
            sign_in_google,
            finish_google_sign_in,
            choose_backup_directory,
            backup_directory_permission,
            write_device_backup,
            save_backup,
        ])
        .build(tauri::generate_context!())
        .expect("could not start Hirz")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<SharedStore>().finish();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        AWAY_AFTER, has_left,
        MAX_BACKUP_BYTES, SESSION_LOCKED, WINDOWS_DIR_KIND, WindowsBackupDirectory,
        atomic_write_file, ensure_session_unlocked, is_inside_app_data_dir,
        reject_reparse_ancestors, safe_backup_name, validate_backup_directory,
    };
    use std::{
        fs,
        path::PathBuf,
        process::Command,
        sync::atomic::Ordering,
    };
    use vault_desktop_store::client::ClientStore;

    #[test]
    fn only_a_while_in_another_program_counts_as_leaving() {
        let start = std::time::Instant::now();
        let second = std::time::Duration::from_secs(1);
        let mut since = Some(start);
        assert!(!has_left(&mut since, start + AWAY_AFTER - second, false));
        assert!(has_left(&mut since, start + AWAY_AFTER, false));
        // A dialog of the app itself starts the time again.
        assert!(!has_left(&mut since, start + AWAY_AFTER, true));
        assert!(!has_left(&mut since, start + AWAY_AFTER + second, false));
        assert!(has_left(&mut since, start + AWAY_AFTER * 2, false));
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "hirz-win-test-{label}-{}",
                super::random_hex().unwrap()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn safe_backup_name_rejects_traversal_separators_and_malformed_names() {
        assert_eq!(safe_backup_name("hirz-vault.json").unwrap(), "hirz-vault.json");
        assert_eq!(safe_backup_name("hirz-2026_12.json").unwrap(), "hirz-2026_12.json");

        for bad in [
            "",
            "hirz-.json",
            "../hirz-vault.json",
            "..\\hirz-vault.json",
            "dir/hirz-vault.json",
            "dir\\hirz-vault.json",
            "C:hirz-vault.json",
            "hirz-a..b.json",
            "hirz-vault\0.json",
            "other.json",
            "hirz-vault.txt",
        ] {
            assert!(safe_backup_name(bad).is_err(), "expected error for {bad:?}");
        }
        assert!(safe_backup_name(&format!("hirz-{}.json", "a".repeat(130))).is_err());
    }

    #[test]
    fn app_data_dir_containment_is_case_insensitive_and_boundary_aware() {
        let root = TempDir::new("appdata");
        let app_dir = root.0.join("app.hirz.vault");
        let inside = app_dir.join("Hirz-12345");
        let sibling = root.0.join("app.hirz.vault2").join("Hirz-12345");
        fs::create_dir_all(&inside).unwrap();
        fs::create_dir_all(&sibling).unwrap();

        assert!(is_inside_app_data_dir(&app_dir, &app_dir).unwrap());
        assert!(is_inside_app_data_dir(&inside, &app_dir).unwrap());
        let upper_inside = PathBuf::from(inside.to_string_lossy().to_uppercase());
        assert!(is_inside_app_data_dir(&upper_inside, &app_dir).unwrap());
        assert!(!is_inside_app_data_dir(&sibling, &app_dir).unwrap());
    }

    #[test]
    fn backup_directory_validation_rejects_app_data_dir_and_unpinned_dirs() {
        let root = TempDir::new("backup");
        let app_dir = root.0.join("app.hirz.vault");
        let store = ClientStore(app_dir.join("vault-store"));
        let outside = root.0.join("Backups").join("Hirz-abc123");
        let inside = app_dir.join("Hirz-abc123");
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&inside).unwrap();

        let inside_dir = WindowsBackupDirectory {
            kind: WINDOWS_DIR_KIND.to_owned(),
            path: inside.to_string_lossy().into_owned(),
        };
        assert!(validate_backup_directory(&inside_dir, &app_dir).is_err());

        let outside_dir = WindowsBackupDirectory {
            kind: WINDOWS_DIR_KIND.to_owned(),
            path: outside.to_string_lossy().into_owned(),
        };
        let validated = validate_backup_directory(&outside_dir, &app_dir).unwrap();
        assert!(!store.is_backup_directory_pinned(&validated).unwrap());

        store.pin_backup_directory(&validated).unwrap();
        assert!(store.is_backup_directory_pinned(&validated).unwrap());
    }

    #[test]
    fn reparse_point_junction_ancestor_is_rejected() {
        let root = TempDir::new("junction");
        let target = root.0.join("RealTarget");
        let backup_inside_target = target.join("Hirz-12345");
        fs::create_dir_all(&backup_inside_target).unwrap();

        let junction = root.0.join("JunctionDir");
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .status();
        if let Ok(exit) = status
            && exit.success()
        {
            let via_junction = junction.join("Hirz-12345");
            assert!(reject_reparse_ancestors(&via_junction, true, "backup.devicePermission").is_err());
            let _ = fs::remove_dir(&junction);
        }
    }

    #[test]
    fn atomic_write_file_writes_and_rejects_oversized_or_directory_targets() {
        let root = TempDir::new("atomic");
        let dest = root.0.join("hirz-backup-1.json");
        atomic_write_file(&dest, br#"{"ok":1}"#).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), br#"{"ok":1}"#);
        atomic_write_file(&dest, br#"{"ok":2}"#).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), br#"{"ok":2}"#);

        let subdir = root.0.join("subdir");
        fs::create_dir(&subdir).unwrap();
        assert!(atomic_write_file(&subdir, b"data").is_err());

        let too_big = vec![b'a'; MAX_BACKUP_BYTES + 1];
        assert_eq!(atomic_write_file(&dest, &too_big).unwrap_err(), "error.backupTooLarge");
    }

    #[test]
    fn session_lock_guard_blocks_only_while_locked() {
        SESSION_LOCKED.store(false, Ordering::SeqCst);
        assert!(ensure_session_unlocked().is_ok());
        SESSION_LOCKED.store(true, Ordering::SeqCst);
        assert_eq!(ensure_session_unlocked().unwrap_err(), "passkey.windowsUnavailable");
        SESSION_LOCKED.store(false, Ordering::SeqCst);
        assert!(ensure_session_unlocked().is_ok());
    }
}
