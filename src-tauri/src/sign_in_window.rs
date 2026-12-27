//! Shows Google's sign-in page in a small window of the user's own default browser, and brings HirzPass back after it.
//!
//! Google does not allow its page inside an app, so this is always the real browser with its normal profile. Only
//! browsers with an "app" window option get the small window. Everything else opens a normal tab.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use reqwest::Url;
use windows_sys::{
    Win32::{
        Foundation::{CloseHandle, HWND, LPARAM, RECT},
        Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow},
        System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW},
        UI::{
            HiDpi::GetDpiForWindow,
            Shell::{ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE, AssocQueryStringW},
            WindowsAndMessaging::{
                EnumWindows, FLASHW_TIMERNOFG, FLASHW_TRAY, FLASHWINFO, FlashWindowEx, GetClassNameW,
                GetForegroundWindow, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
                PostMessageW, SW_RESTORE, SetForegroundWindow, ShowWindow, WM_CLOSE,
            },
        },
    },
    core::BOOL,
};

use crate::google_oauth::{Browser, GoogleError};

const WIDTH: i32 = 480;
const HEIGHT: i32 = 680;
/// Browsers that open an address in a small window of its own with `--app`.
const WITH_APP_WINDOW: [&str; 4] = ["msedge.exe", "chrome.exe", "brave.exe", "vivaldi.exe"];

fn text(units: &[u16]) -> String {
    String::from_utf16_lossy(&units[..units.iter().position(|&unit| unit == 0).unwrap_or(units.len())])
}

/// The program that Windows opens web addresses with.
fn default_browser() -> Option<PathBuf> {
    let wide = |value: &str| value.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (protocol, verb) = (wide("https"), wide("open"));
    let mut path = [0u16; 1024];
    let mut length = path.len() as u32;
    // SAFETY: the strings end with a zero, and `length` is the size of `path`.
    let result = unsafe {
        AssocQueryStringW(
            ASSOCF_IS_PROTOCOL,
            ASSOCSTR_EXECUTABLE,
            protocol.as_ptr(),
            verb.as_ptr(),
            path.as_mut_ptr(),
            &mut length,
        )
    };
    let path = PathBuf::from(text(&path));
    (result == 0 && path.is_absolute() && path.is_file()).then_some(path)
}

fn has_app_window(browser: &Path) -> bool {
    browser
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| WITH_APP_WINDOW.iter().any(|known| name.eq_ignore_ascii_case(known)))
}

/// The left top corner that puts the small window in the middle of the app and inside its screen, in the units of the browser.
fn corner(app: RECT, screen: RECT, scale: f64) -> (i32, i32) {
    let along = |from: i32, to: i32, low: i32, high: i32, size: i32| {
        let size = (f64::from(size) * scale) as i32;
        let start = (from + (to - from - size) / 2).min(high - size).max(low);
        (f64::from(start) / scale).round() as i32
    };
    (
        along(app.left, app.right, screen.left, screen.right, WIDTH),
        along(app.top, app.bottom, screen.top, screen.bottom, HEIGHT),
    )
}

fn corner_for(app: HWND) -> Option<(i32, i32)> {
    // SAFETY: `app` is the app's own window, and both structures live through the calls.
    unsafe {
        let mut window: RECT = std::mem::zeroed();
        let mut monitor: MONITORINFO = std::mem::zeroed();
        monitor.cbSize = size_of::<MONITORINFO>() as u32;
        let dpi = GetDpiForWindow(app);
        if dpi == 0
            || IsIconic(app) != 0
            || GetWindowRect(app, &mut window) == 0
            || GetMonitorInfoW(MonitorFromWindow(app, MONITOR_DEFAULTTONEAREST), &mut monitor) == 0
        {
            return None;
        }
        Some(corner(window, monitor.rcWork, f64::from(dpi) / 96.0))
    }
}

fn arguments(address: &Url, corner: Option<(i32, i32)>) -> Vec<String> {
    let mut list = vec![format!("--app={address}"), format!("--window-size={WIDTH},{HEIGHT}")];
    list.extend(corner.map(|(x, y)| format!("--window-position={x},{y}")));
    list
}

unsafe extern "system" fn collect(window: HWND, list: LPARAM) -> BOOL {
    // SAFETY: `list` is the vector that `windows_of` passes and keeps until EnumWindows returns.
    unsafe { (*(list as *mut Vec<HWND>)).push(window) };
    1
}

fn belongs_to(window: HWND, browser: &Path) -> bool {
    // SAFETY: Windows checks the handles, the buffers have the given sizes, and the process handle is closed.
    unsafe {
        let mut class = [0u16; 64];
        GetClassNameW(window, class.as_mut_ptr(), class.len() as i32);
        if IsWindowVisible(window) == 0 || text(&class) != "Chrome_WidgetWin_1" {
            return false;
        }
        let mut id = 0;
        GetWindowThreadProcessId(window, &mut id);
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id);
        if process.is_null() {
            return false;
        }
        let mut path = [0u16; 1024];
        let mut length = path.len() as u32;
        let found = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length) != 0;
        CloseHandle(process);
        found && text(&path).eq_ignore_ascii_case(&browser.to_string_lossy())
    }
}

fn windows_of(browser: &Path) -> HashSet<isize> {
    let mut all: Vec<HWND> = Vec::new();
    // SAFETY: the callback uses the vector only during this call.
    unsafe { EnumWindows(Some(collect), &mut all as *mut Vec<HWND> as LPARAM) };
    all.into_iter()
        .filter(|&window| belongs_to(window, browser))
        .map(|window| window as isize)
        .collect()
}

/// The small window of one sign-in. The browser does not tell which window is ours, so these are its windows that were not
/// there before.
pub struct SmallWindow {
    browser: PathBuf,
    before: HashSet<isize>,
}

impl SmallWindow {
    fn open(address: &Url, app: isize) -> Option<Self> {
        let browser = default_browser().filter(|path| has_app_window(path))?;
        let before = windows_of(&browser);
        // Started directly with separate arguments, never through a shell.
        Command::new(&browser)
            .args(arguments(address, corner_for(app as HWND)))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        Some(Self { browser, before })
    }

    fn windows(&self) -> Vec<isize> {
        windows_of(&self.browser).difference(&self.before).copied().collect()
    }

    /// Asks the window to close, like its own X button, when the page could not do it. Only a window that shows nothing but
    /// our own last page has exactly this title. A window with other tabs has a longer one.
    pub fn close(&self, title: &str) {
        for _ in 0..12 {
            thread::sleep(Duration::from_millis(100));
            let windows = self.windows();
            if windows.is_empty() {
                return;
            }
            for window in windows {
                let mut found = [0u16; 256];
                // SAFETY: the buffer has the given size. Windows ignores a handle that is gone.
                unsafe {
                    GetWindowTextW(window as HWND, found.as_mut_ptr(), found.len() as i32);
                    if text(&found) == title {
                        PostMessageW(window as HWND, WM_CLOSE, 0, 0);
                        thread::sleep(Duration::from_millis(150));
                        return;
                    }
                }
            }
        }
    }
}

/// The browser of one sign-in. `newest` tells whether the user has not started another one since.
pub struct SignInBrowser<Newest: Fn() -> bool> {
    app: isize,
    arabic: bool,
    newest: Newest,
    pub window: Option<SmallWindow>,
    seen: bool,
    looked: Instant,
    gone: Option<Instant>,
}

impl<Newest: Fn() -> bool> SignInBrowser<Newest> {
    pub fn new(app: isize, arabic: bool, newest: Newest) -> Self {
        Self { app, arabic, newest, window: None, seen: false, looked: Instant::now(), gone: None }
    }
}

impl<Newest: Fn() -> bool> Browser for SignInBrowser<Newest> {
    fn open(&mut self, address: &Url) -> Result<(), GoogleError> {
        self.window = SmallWindow::open(address, self.app);
        if self.window.is_some() {
            return Ok(());
        }
        webbrowser::open(address.as_str()).map_err(|_| GoogleError::Browser)
    }

    /// A newer sign-in, or a small window that was there and has been gone for a moment.
    fn canceled(&mut self) -> bool {
        if !(self.newest)() {
            return true;
        }
        let Some(window) = &self.window else {
            return false;
        };
        if self.looked.elapsed() < Duration::from_millis(300) {
            return false;
        }
        self.looked = Instant::now();
        if !window.windows().is_empty() {
            self.seen = true;
            self.gone = None;
            return false;
        }
        self.seen && self.gone.get_or_insert_with(Instant::now).elapsed() > Duration::from_secs(1)
    }

    fn arabic(&self) -> bool {
        self.arabic
    }
}

/// Shows the app's own window again. When Windows does not let it come to the front, its taskbar icon flashes instead.
pub fn bring_back(app: isize) {
    let app = app as HWND;
    // SAFETY: `app` is the app's own window, and the structure lives through the call.
    unsafe {
        if IsIconic(app) != 0 {
            ShowWindow(app, SW_RESTORE);
        }
        SetForegroundWindow(app);
        thread::sleep(Duration::from_millis(150));
        if GetForegroundWindow() != app {
            FlashWindowEx(&FLASHWINFO {
                cbSize: size_of::<FLASHWINFO>() as u32,
                hwnd: app,
                dwFlags: FLASHW_TRAY | FLASHW_TIMERNOFG,
                uCount: 0,
                dwTimeout: 0,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: RECT = RECT { left: 0, top: 0, right: 1920, bottom: 1040 };

    #[test]
    fn the_small_window_is_in_the_middle_of_the_app_and_on_its_screen() {
        let app = RECT { left: 400, top: 100, right: 1500, bottom: 880 };
        assert_eq!(corner(app, SCREEN, 1.0), (710, 150));
        assert_eq!(corner(app, SCREEN, 1.25), (520, 52));
        let low = RECT { left: 1700, top: 700, right: 2300, bottom: 1300 };
        assert_eq!(corner(low, SCREEN, 1.0), (1440, 360));
        let high = RECT { left: -300, top: -200, right: 100, bottom: 300 };
        assert_eq!(corner(high, SCREEN, 1.0), (0, 0));
    }

    #[test]
    fn the_address_is_one_argument_as_the_app_made_it() {
        let address = Url::parse("https://accounts.google.com/o/oauth2/v2/auth?scope=openid+email&state=a%22b").unwrap();
        let list = arguments(&address, Some((10, -20)));
        assert_eq!(list[0], format!("--app={}", address.as_str()));
        assert_eq!(&list[1..], ["--window-size=480,680", "--window-position=10,-20"]);
        assert_eq!(arguments(&address, None).len(), 2);
    }

    #[test]
    fn only_known_browsers_get_the_small_window() {
        assert!(has_app_window(Path::new(r"C:\Program Files\Google\Chrome\Application\chrome.exe")));
        assert!(has_app_window(Path::new(r"C:\Edge\MSEDGE.EXE")));
        assert!(!has_app_window(Path::new(r"C:\Program Files\Mozilla Firefox\firefox.exe")));
        assert!(!has_app_window(Path::new(r"C:\chrome.exe\other.exe")));
    }

    #[test]
    fn a_newer_sign_in_cancels_this_one() {
        assert!(SignInBrowser::new(0, false, || false).canceled());
        assert!(!SignInBrowser::new(0, false, || true).canceled());
    }
}
