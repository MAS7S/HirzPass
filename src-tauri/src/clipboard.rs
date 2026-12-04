use std::{ptr, sync::Mutex, thread, time::Duration};
use windows_sys::Win32::{
    Foundation::{GlobalFree, HWND},
    System::{
        DataExchange::{
            CloseClipboard, EmptyClipboard, GetClipboardSequenceNumber, OpenClipboard,
            RegisterClipboardFormatW, SetClipboardData,
        },
        Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock},
    },
};
use zeroize::{Zeroize, Zeroizing};

const UNICODE_TEXT: u32 = 13;
const UNAVAILABLE: &str = "clipboard.unavailable";
static OWNED: Mutex<Option<u32>> = Mutex::new(None);

struct OpenClipboardGuard;

impl OpenClipboardGuard {
    fn open(hwnd: HWND) -> Result<Self, &'static str> {
        if unsafe { OpenClipboard(hwnd) } == 0 {
            return Err(UNAVAILABLE);
        }
        Ok(Self)
    }

    fn empty(&self) -> Result<(), &'static str> {
        if unsafe { EmptyClipboard() } == 0 {
            return Err(UNAVAILABLE);
        }
        Ok(())
    }

    fn set(&self, format: u32, bytes: &[u8]) -> Result<(), &'static str> {
        // Windows accepts a movable global allocation and takes ownership on success.
        let handle = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) };
        if handle.is_null() {
            return Err(UNAVAILABLE);
        }
        let buffer = unsafe { GlobalLock(handle) }.cast::<u8>();
        if buffer.is_null() {
            unsafe { GlobalFree(handle) };
            return Err(UNAVAILABLE);
        }
        unsafe {
            ptr::copy_nonoverlapping(bytes.as_ptr(), buffer, bytes.len());
            GlobalUnlock(handle);
        }
        if unsafe { SetClipboardData(format, handle) }.is_null() {
            let buffer = unsafe { GlobalLock(handle) }.cast::<u8>();
            if !buffer.is_null() {
                unsafe {
                    core::slice::from_raw_parts_mut(buffer, bytes.len()).zeroize();
                    GlobalUnlock(handle);
                }
            }
            unsafe { GlobalFree(handle) };
            return Err(UNAVAILABLE);
        }
        Ok(())
    }
}

impl Drop for OpenClipboardGuard {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

pub fn copy(hwnd: isize, value: Zeroizing<String>, seconds: u64) -> Result<(), &'static str> {
    if value.is_empty() || value.contains('\0') || !(5..=60).contains(&seconds) {
        return Err(UNAVAILABLE);
    }
    let mut text = Zeroizing::new(Vec::with_capacity(value.len() * 2 + 2));
    for unit in value.encode_utf16().chain([0]) {
        text.extend_from_slice(&unit.to_le_bytes());
    }
    let format: Vec<u16> = "ExcludeClipboardContentFromMonitorProcessing"
        .encode_utf16()
        .chain([0])
        .collect();
    let sequence = {
        let mut owned = OWNED.lock().map_err(|_| UNAVAILABLE)?;
        let clipboard = OpenClipboardGuard::open(hwnd as HWND)?;
        let sensitive = unsafe { RegisterClipboardFormatW(format.as_ptr()) };
        if sensitive == 0 {
            return Err(UNAVAILABLE);
        }
        clipboard.empty()?;
        *owned = None;
        // Prevent Windows clipboard history and cloud clipboard from retaining this data.
        clipboard.set(sensitive, &[0])?;
        clipboard.set(UNICODE_TEXT, &text)?;
        let sequence = unsafe { GetClipboardSequenceNumber() };
        *owned = Some(sequence);
        sequence
    };
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(seconds));
        for _ in 0..20 {
            if clear(hwnd, Some(sequence)).is_ok() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    });
    Ok(())
}

pub fn clear(hwnd: isize, expected: Option<u32>) -> Result<(), &'static str> {
    let mut owned = OWNED.lock().map_err(|_| UNAVAILABLE)?;
    let Some(sequence) = *owned else {
        return Ok(());
    };
    if expected.is_some_and(|value| value != sequence) {
        return Ok(());
    }
    let clipboard = OpenClipboardGuard::open(hwnd as HWND)?;
    if unsafe { GetClipboardSequenceNumber() } == sequence {
        clipboard.empty()?;
    }
    *owned = None;
    Ok(())
}
