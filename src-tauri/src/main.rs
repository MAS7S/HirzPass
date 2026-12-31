#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod clipboard;
#[cfg(windows)]
#[path = "../../crates/hirz-desktop/src/google_oauth.rs"]
mod google_oauth;
#[cfg(windows)]
mod sign_in_window;
#[cfg(windows)]
mod store;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_consent;
#[cfg(windows)]
mod windows_hello;

#[cfg(windows)]
fn main() {
    windows::run();
}

#[cfg(not(windows))]
fn main() {}
