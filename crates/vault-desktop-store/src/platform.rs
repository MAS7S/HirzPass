use std::io;

const DEFAULT_MAGIC: &[u8] = b"HIRZ-DPAPI-1\0";

#[cfg(not(windows))]
pub fn protect(data: Vec<u8>) -> io::Result<Vec<u8>> {
    Ok(data)
}

#[cfg(not(windows))]
pub fn unprotect(data: Vec<u8>) -> io::Result<Vec<u8>> {
    Ok(data)
}

#[cfg(not(windows))]
pub fn protect_with_magic(magic: &[u8], data: Vec<u8>) -> io::Result<Vec<u8>> {
    if magic == DEFAULT_MAGIC {
        return Ok(data);
    }
    Ok([magic, &data].concat())
}

#[cfg(not(windows))]
pub fn unprotect_with_magic(magic: &[u8], data: Vec<u8>) -> io::Result<Vec<u8>> {
    if magic == DEFAULT_MAGIC && !data.starts_with(magic) {
        return Ok(data);
    }
    let Some(rest) = data.strip_prefix(magic) else {
        return Err(io::ErrorKind::InvalidData.into());
    };
    Ok(rest.to_vec())
}

#[cfg(windows)]
mod windows {
    use super::{DEFAULT_MAGIC, io};
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    use zeroize::{Zeroize, Zeroizing};

    pub fn protect(data: Vec<u8>) -> io::Result<Vec<u8>> {
        protect_with_magic(DEFAULT_MAGIC, data)
    }

    pub fn protect_with_magic(magic: &[u8], data: Vec<u8>) -> io::Result<Vec<u8>> {
        let mut data = Zeroizing::new(data);
        apply(&mut data, true).map(|protected| [magic, &protected].concat())
    }

    pub fn unprotect_with_magic(magic: &[u8], mut data: Vec<u8>) -> io::Result<Vec<u8>> {
        if !data.starts_with(magic) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let result = apply(&mut data[magic.len()..], false);
        data.zeroize();
        result
    }

    pub fn unprotect_required(data: Vec<u8>) -> io::Result<Vec<u8>> {
        unprotect_with_magic(DEFAULT_MAGIC, data)
    }

    pub fn unprotect(data: Vec<u8>) -> io::Result<Vec<u8>> {
        if !data.starts_with(DEFAULT_MAGIC) {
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
pub use windows::{
    protect, protect_with_magic, unprotect, unprotect_required, unprotect_with_magic,
};

#[cfg(not(windows))]
pub use unprotect as unprotect_required;
