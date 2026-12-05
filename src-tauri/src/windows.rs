use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Serialize;
use std::{io, path::PathBuf};
use tauri::{Emitter, Manager, State, WebviewWindow};
use vault_desktop_store::{
    DesktopVault, StoreError,
    client::{ClientData, ClientSnapshot, ClientStore},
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
        ])
        .run(tauri::generate_context!())
        .expect("could not start Hirz");
}
