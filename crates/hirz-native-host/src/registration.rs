use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
};

pub const NATIVE_HOST_NAME: &str = "app.hirz.vault";
pub const NATIVE_HOST_DESCRIPTION: &str = "HirzPass Native Messaging Host";
pub const CHROME_REG_SUBKEY: &str = r"Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault";
pub const EDGE_REG_SUBKEY: &str = r"Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault";
const DEFAULT_FALLBACK_ORIGIN: &str = "chrome-extension://hirzpass/";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct ManifestDocument {
    name: String,
    description: String,
    path: String,
    #[serde(rename = "type")]
    host_type: String,
    #[serde(default)]
    allowed_origins: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
struct PartialManifest {
    #[serde(default)]
    allowed_origins: Vec<String>,
}

pub fn canonical_manifest_path_for(local_app_data: &Path) -> PathBuf {
    local_app_data
        .join(NATIVE_HOST_NAME)
        .join("native-host")
        .join("hirz-native-host.json")
}

pub fn canonical_manifest_path() -> io::Result<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "LOCALAPPDATA missing"))?;
    Ok(canonical_manifest_path_for(&base))
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

pub fn normalize_allowed_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let host = if let Some(rest) = trimmed.strip_prefix("chrome-extension://") {
        rest.trim_end_matches('/')
    } else if trimmed.contains("://") {
        return None;
    } else {
        trimmed.trim_matches('/')
    };
    if host.is_empty() || host.contains('/') || host.chars().any(char::is_whitespace) {
        return None;
    }
    Some(format!("chrome-extension://{host}/"))
}

fn read_manifest_origins(path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let trimmed = raw.trim_start_matches('\u{feff}');
    let Ok(parsed) = serde_json::from_str::<PartialManifest>(trimmed) else {
        return Vec::new();
    };
    parsed
        .allowed_origins
        .into_iter()
        .filter_map(|origin| normalize_allowed_origin(&origin))
        .collect()
}

pub fn merge_allowed_origins(existing_paths: &[&Path], extra_extension_ids: &[&str]) -> Vec<String> {
    let mut merged = Vec::new();
    let mut seen = HashSet::new();

    for path in existing_paths {
        for origin in read_manifest_origins(path) {
            if seen.insert(origin.clone()) {
                merged.push(origin);
            }
        }
    }

    for extra in extra_extension_ids {
        if let Some(origin) = normalize_allowed_origin(extra) {
            if seen.insert(origin.clone()) {
                merged.push(origin);
            }
        }
    }

    if merged.is_empty() {
        merged.push(DEFAULT_FALLBACK_ORIGIN.to_string());
    }

    merged
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

fn register_host_manifest_only(
    manifest_path: &Path,
    host_exe_path: &Path,
    extra_manifest_sources: &[&Path],
    extra_extension_ids: &[&str],
    remove_legacy_paths: &[&Path],
) -> io::Result<()> {
    let clean_exe = strip_verbatim_prefix(host_exe_path);
    let mut search_paths: Vec<&Path> = Vec::with_capacity(1 + extra_manifest_sources.len());
    search_paths.push(manifest_path);
    for path in extra_manifest_sources {
        if *path != manifest_path {
            search_paths.push(path);
        }
    }

    let allowed_origins = merge_allowed_origins(&search_paths, extra_extension_ids);
    let doc = ManifestDocument {
        name: NATIVE_HOST_NAME.to_string(),
        description: NATIVE_HOST_DESCRIPTION.to_string(),
        path: clean_exe.to_string_lossy().into_owned(),
        host_type: "stdio".to_string(),
        allowed_origins,
    };

    let mut payload = serde_json::to_vec_pretty(&doc)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    payload.push(b'\n');
    write_atomic(manifest_path, &payload)?;

    for legacy_path in remove_legacy_paths {
        if *legacy_path != manifest_path {
            let _ = fs::remove_file(legacy_path);
        }
    }

    Ok(())
}

#[cfg(windows)]
fn wide_null(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn write_hkcu_default_sz(subkey: &str, value: &Path) -> io::Result<()> {
    use std::ptr;
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
            RegCreateKeyExW, RegSetValueExW,
        },
    };

    let subkey_w = wide_null(std::ffi::OsStr::new(subkey));
    let val_w = wide_null(strip_verbatim_prefix(value).as_os_str());
    let cb_data = u32::try_from(val_w.len() * std::mem::size_of::<u16>())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "registry value too long"))?;

    let mut hkey: HKEY = ptr::null_mut();
    let create_status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            0,
            ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            ptr::null(),
            &mut hkey,
            ptr::null_mut(),
        )
    };
    if create_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(create_status as i32));
    }

    let set_status = unsafe {
        RegSetValueExW(
            hkey,
            ptr::null(),
            0,
            REG_SZ,
            val_w.as_ptr().cast::<u8>(),
            cb_data,
        )
    };
    unsafe {
        RegCloseKey(hkey);
    }
    if set_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(set_status as i32));
    }

    Ok(())
}

#[cfg(not(windows))]
fn write_hkcu_default_sz(_subkey: &str, _value: &Path) -> io::Result<()> {
    Ok(())
}

pub fn register_host(
    host_exe_path: &Path,
    legacy_manifest_paths: &[&Path],
    extra_extension_ids: &[&str],
) -> io::Result<PathBuf> {
    let manifest_path = canonical_manifest_path()?;

    let mut known_legacy = Vec::new();
    for path in legacy_manifest_paths {
        known_legacy.push((*path).to_path_buf());
    }
    if let Some(parent) = host_exe_path.parent() {
        known_legacy.push(parent.join("hirz-native-host.json"));
    }
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        known_legacy.push(local_app_data.join("HirzPass").join("hirz-native-host.json"));
        known_legacy.push(
            local_app_data
                .join("Programs")
                .join("HirzPass")
                .join("hirz-native-host.json"),
        );
    }

    let source_refs: Vec<&Path> = known_legacy.iter().map(PathBuf::as_path).collect();
    let mut remove_paths: Vec<&Path> = legacy_manifest_paths.to_vec();
    let sibling = host_exe_path.parent().map(|p| p.join("hirz-native-host.json"));
    if let Some(ref sibling_path) = sibling {
        remove_paths.push(sibling_path.as_path());
    }

    register_host_manifest_only(
        &manifest_path,
        host_exe_path,
        &source_refs,
        extra_extension_ids,
        &remove_paths,
    )?;

    write_hkcu_default_sz(CHROME_REG_SUBKEY, &manifest_path)?;
    write_hkcu_default_sz(EDGE_REG_SUBKEY, &manifest_path)?;

    Ok(manifest_path)
}

pub fn ensure_registered_for_current_app() -> io::Result<Option<PathBuf>> {
    let current_exe = std::env::current_exe()?;
    let Some(exe_dir) = current_exe.parent() else {
        return Ok(None);
    };
    let host_exe = exe_dir.join("hirz-native-host.exe");
    if !host_exe.is_file() {
        return Ok(None);
    }
    register_host(&host_exe, &[], &[]).map(Some)
}

#[cfg(test)]
mod tests {
    use super::{
        DEFAULT_FALLBACK_ORIGIN, ManifestDocument, canonical_manifest_path_for,
        merge_allowed_origins, normalize_allowed_origin, register_host_manifest_only,
    };
    use std::{fs, path::PathBuf};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "hirz-nm-reg-{label}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn canonical_path_matches_storage_dir() {
        let local_app_data = PathBuf::from(r"C:\Users\Alice\AppData\Local");
        assert_eq!(
            canonical_manifest_path_for(&local_app_data),
            local_app_data
                .join("app.hirz.vault")
                .join("native-host")
                .join("hirz-native-host.json")
        );
    }

    #[test]
    fn normalize_and_merge_preserves_custom_extension_ids() {
        assert_eq!(
            normalize_allowed_origin("chrome-extension://abcdefghijklmnopabcdefghijklmnop"),
            Some("chrome-extension://abcdefghijklmnopabcdefghijklmnop/".to_string())
        );
        assert_eq!(
            normalize_allowed_origin("abcdefghijklmnopabcdefghijklmnop"),
            Some("chrome-extension://abcdefghijklmnopabcdefghijklmnop/".to_string())
        );
        assert_eq!(normalize_allowed_origin("https://evil.example/"), None);

        let dir = TempDir::new("merge");
        let existing_manifest = dir.0.join("existing.json");
        let legacy_manifest = dir.0.join("legacy.json");
        fs::write(
            &existing_manifest,
            r#"{"allowed_origins":["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"]}"#,
        )
        .unwrap();
        fs::write(
            &legacy_manifest,
            r#"{"allowed_origins":["chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/","chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"]}"#,
        )
        .unwrap();

        let merged = merge_allowed_origins(
            &[&existing_manifest, &legacy_manifest],
            &["cccccccccccccccccccccccccccccccc"],
        );
        assert_eq!(
            merged,
            vec![
                "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
                "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/",
                "chrome-extension://cccccccccccccccccccccccccccccccc/",
            ]
        );

        let empty_merged = merge_allowed_origins(&[&dir.0.join("missing.json")], &[]);
        assert_eq!(empty_merged, vec![DEFAULT_FALLBACK_ORIGIN]);
    }

    #[test]
    fn register_host_updates_path_preserves_origins_and_removes_legacy() {
        let dir = TempDir::new("upgrade");
        let canonical = dir.0.join("app.hirz.vault").join("native-host").join("hirz-native-host.json");
        let legacy = dir.0.join("HirzPass").join("hirz-native-host.json");
        let host_exe = dir.0.join("HirzPass").join("hirz-native-host.exe");
        fs::create_dir_all(canonical.parent().unwrap()).unwrap();
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(
            &canonical,
            r#"{"name":"app.hirz.vault","description":"old","path":"C:\\Old\\hirz-native-host.exe","type":"stdio","allowed_origins":["chrome-extension://unpackedcustomid1234567890123456/"]}"#,
        )
        .unwrap();
        fs::write(
            &legacy,
            r#"{"name":"app.hirz.vault","description":"legacy","path":"C:\\Legacy\\hirz-native-host.exe","type":"stdio","allowed_origins":["chrome-extension://hirzpass/","chrome-extension://anothercustomid123456789012345/"]}"#,
        )
        .unwrap();

        register_host_manifest_only(&canonical, &host_exe, &[&legacy], &[], &[&legacy]).unwrap();

        let written: ManifestDocument =
            serde_json::from_str(&fs::read_to_string(&canonical).unwrap()).unwrap();
        assert_eq!(written.name, "app.hirz.vault");
        assert_eq!(written.host_type, "stdio");
        assert_eq!(written.path, host_exe.to_string_lossy());
        assert_eq!(
            written.allowed_origins,
            vec![
                "chrome-extension://unpackedcustomid1234567890123456/",
                "chrome-extension://hirzpass/",
                "chrome-extension://anothercustomid123456789012345/",
            ]
        );
        assert!(!legacy.exists());
    }
}
