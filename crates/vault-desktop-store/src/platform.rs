use std::io;

#[cfg(not(windows))]
pub fn protect(data: Vec<u8>) -> io::Result<Vec<u8>> {
    Ok(data)
}

#[cfg(not(windows))]
pub fn unprotect(data: Vec<u8>) -> io::Result<Vec<u8>> {
    Ok(data)
}

#[cfg(windows)]
mod windows {
    use super::io;
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    use zeroize::{Zeroize, Zeroizing};

    const MAGIC: &[u8] = b"HIRZ-DPAPI-1\0";

    pub fn protect(data: Vec<u8>) -> io::Result<Vec<u8>> {
        let mut data = Zeroizing::new(data);
        apply(&mut data, true).map(|protected| [MAGIC, &protected].concat())
    }

    pub fn unprotect_required(mut data: Vec<u8>) -> io::Result<Vec<u8>> {
        if !data.starts_with(MAGIC) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        apply(&mut data[MAGIC.len()..], false)
    }

    pub fn unprotect(data: Vec<u8>) -> io::Result<Vec<u8>> {
        if !data.starts_with(MAGIC) {
            return Ok(data);
        }
        unprotect_required(data)
    }

    fn apply(data: &mut [u8], protect: bool) -> io::Result<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(data.len()).map_err(|_| io::ErrorKind::InvalidData)?,
            pbData: data.as_mut_ptr(),
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // DPAPI borrows the input and allocates the output with LocalAlloc on success.
        // UI is disabled and the machine-wide flag is deliberately omitted.
        let success = unsafe {
            if protect {
                CryptProtectData(
                    &input,
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    ptr::null_mut(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
        };
        if success == 0 {
            return Err(io::Error::last_os_error());
        }
        if output.pbData.is_null() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        // The successful output is owned until LocalFree. Clear the Win32 buffer
        // before freeing it because unprotect can hold a vault unlock secret.
        let result = unsafe {
            let output_bytes = slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
            let result = output_bytes.to_vec();
            output_bytes.zeroize();
            LocalFree(output.pbData.cast());
            result
        };
        Ok(result)
    }
}

#[cfg(windows)]
pub use windows::{protect, unprotect, unprotect_required};

#[cfg(not(windows))]
pub use unprotect as unprotect_required;
