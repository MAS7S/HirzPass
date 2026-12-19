//! Single source of truth for registering the HirzPass native messaging host
//! with Chrome and Edge for the current Windows user.
//!
//! Two callers share this module:
//! - the installer (`hirz-native-host.exe --register`), which is authoritative
//!   and claims the registration for the installation it ships with;
//! - desktop app startup, which only repairs a registration it already owns
//!   (or one whose previous owner no longer exists), so an older or separate
//!   copy of HirzPass can never silently take over another installation.
//!
//! When no valid extension ID is known yet, registration is `Pending`: no
//! manifest with a placeholder origin is written and the browsers are not
//! pointed anywhere. That outcome is clean (exit code 0) and leaves a
//! diagnostic in `registration-status.json` next to the manifest.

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
const HOST_EXE_NAME: &str = "hirz-native-host.exe";
const MANIFEST_FILE_NAME: &str = "hirz-native-host.json";
const STATUS_FILE_NAME: &str = "registration-status.json";
const EXTENSION_ORIGIN_PREFIX: &str = "chrome-extension://";
const EXTENSION_ID_LEN: usize = 32;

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
    path: Option<String>,
    #[serde(default)]
    allowed_origins: Vec<String>,
}

/// Who asked for the registration. Only the installer may replace a
/// registration owned by another live installation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationTrigger {
    Installer,
    Startup,
}

impl RegistrationTrigger {
    fn as_str(self) -> &'static str {
        match self {
            Self::Installer => "installer",
            Self::Startup => "startup",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SkipReason {
    /// The running app has no bundled host next to it (e.g. a bare dev build).
    HostExecutableMissing(PathBuf),
    /// Another installation that still exists owns the registration.
    OwnedByOtherInstallation { owner: PathBuf },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegistrationOutcome {
    Registered {
        manifest_path: PathBuf,
        allowed_origins: Vec<String>,
        /// The host path the registration pointed at before, if it was not this host.
        previous_owner: Option<PathBuf>,
    },
    /// No valid extension ID is known yet; nothing was registered.
    Pending {
        manifest_path: PathBuf,
    },
    Skipped(SkipReason),
}

impl RegistrationOutcome {
    pub fn describe(&self) -> String {
        match self {
            Self::Registered {
                manifest_path,
                allowed_origins,
                previous_owner,
            } => {
                let mut text = format!(
                    "registered {} for {} extension origin(s); manifest {}",
                    NATIVE_HOST_NAME,
                    allowed_origins.len(),
                    manifest_path.display()
                );
                if let Some(owner) = previous_owner {
                    text.push_str(&format!("; replaced previous host {}", owner.display()));
                }
                text
            }
            Self::Pending { .. } => pending_detail(),
            Self::Skipped(SkipReason::HostExecutableMissing(path)) => {
                format!("skipped: no bundled host at {}", path.display())
            }
            Self::Skipped(SkipReason::OwnedByOtherInstallation { owner }) => format!(
                "skipped: registration belongs to another installation ({}); reinstall HirzPass to move it",
                owner.display()
            ),
        }
    }
}

fn pending_detail() -> String {
    format!(
        "pending: no valid Chrome/Edge extension ID is known yet, so no browser was pointed at the host. \
         Install the HirzPass extension, then run `{HOST_EXE_NAME} --register --extension-id <32-letter ID>` \
         or `scripts/register-native-host.ps1 -ExtensionId <ID>`."
    )
}

/// Reads and updates the per-user browser registration (HKCU on Windows).
pub trait HostRegistry {
    /// Manifest paths the browsers currently resolve the host to.
    fn registered_manifest_paths(&self) -> Vec<PathBuf>;
    /// Points every supported browser at `manifest_path`.
    fn point_to_manifest(&mut self, manifest_path: &Path) -> io::Result<()>;
}

pub struct RegistrationRequest {
    pub trigger: RegistrationTrigger,
    pub host_exe: PathBuf,
    /// Canonical manifest location that the browsers will be pointed at.
    pub manifest_path: PathBuf,
    /// Additional manifests whose allowed origins are carried over.
    pub origin_sources: Vec<PathBuf>,
    /// Legacy manifests deleted once a registration has been written.
    pub remove_after_registration: Vec<PathBuf>,
    /// Extension IDs (or `chrome-extension://` origins) to allow.
    pub extension_ids: Vec<String>,
}

pub fn canonical_manifest_path_for(local_app_data: &Path) -> PathBuf {
    local_app_data
        .join(NATIVE_HOST_NAME)
        .join("native-host")
        .join(MANIFEST_FILE_NAME)
}

pub fn canonical_manifest_path() -> io::Result<PathBuf> {
    Ok(canonical_manifest_path_for(&local_app_data()?))
}

pub fn status_path_for(manifest_path: &Path) -> PathBuf {
    manifest_path.with_file_name(STATUS_FILE_NAME)
}

fn local_app_data() -> io::Result<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "LOCALAPPDATA missing"))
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

/// Chrome and Edge extension IDs are exactly 32 characters in `a..=p`.
pub fn is_valid_extension_id(id: &str) -> bool {
    id.len() == EXTENSION_ID_LEN && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

/// Accepts a bare extension ID or a `chrome-extension://<id>/` origin and
/// returns the normalized origin, or `None` if it is not a real extension.
pub fn extension_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let id = match trimmed.strip_prefix(EXTENSION_ORIGIN_PREFIX) {
        Some(rest) => rest.strip_suffix('/').unwrap_or(rest),
        None if trimmed.contains("://") => return None,
        None => trimmed,
    };
    is_valid_extension_id(id).then(|| format!("{EXTENSION_ORIGIN_PREFIX}{id}/"))
}

fn read_partial_manifest(path: &Path) -> Option<PartialManifest> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

/// Merges valid origins from existing manifests and extra IDs, preserving
/// first-seen order. Invalid or placeholder origins are dropped; the result
/// is empty when nothing valid is known.
pub fn merge_allowed_origins(
    existing_paths: &[&Path],
    extra_extension_ids: &[&str],
) -> Vec<String> {
    let mut merged = Vec::new();
    let mut seen = HashSet::new();
    let existing = existing_paths
        .iter()
        .filter_map(|path| read_partial_manifest(path))
        .flat_map(|manifest| manifest.allowed_origins);
    let extra = extra_extension_ids.iter().map(|id| (*id).to_string());
    for origin in existing
        .chain(extra)
        .filter_map(|raw| extension_origin(&raw))
    {
        if seen.insert(origin.clone()) {
            merged.push(origin);
        }
    }
    merged
}

fn host_path_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = strip_verbatim_prefix(&resolved)
        .to_string_lossy()
        .replace('/', "\\");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn same_host_path(a: &Path, b: &Path) -> bool {
    host_path_key(a) == host_path_key(b)
}

fn push_unique(paths: &mut Vec<PathBuf>, path: &Path) {
    if !paths.iter().any(|known| same_host_path(known, path)) {
        paths.push(path.to_path_buf());
    }
}

struct Ownership {
    /// First host path found in a current manifest that is not this host.
    previous_owner: Option<PathBuf>,
    /// First such host that still exists on disk.
    live_foreign_owner: Option<PathBuf>,
}

fn inspect_ownership(manifests: &[PathBuf], host_exe: &Path) -> Ownership {
    let mut ownership = Ownership {
        previous_owner: None,
        live_foreign_owner: None,
    };
    for manifest in manifests {
        let Some(owner) = read_partial_manifest(manifest)
            .and_then(|doc| doc.path)
            .filter(|path| !path.trim().is_empty())
            .map(PathBuf::from)
        else {
            continue;
        };
        if same_host_path(&owner, host_exe) {
            continue;
        }
        if ownership.previous_owner.is_none() {
            ownership.previous_owner = Some(owner.clone());
        }
        if ownership.live_foreign_owner.is_none() && owner.is_file() {
            ownership.live_foreign_owner = Some(owner);
        }
    }
    ownership
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, bytes)?;
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

#[derive(Serialize)]
struct StatusDocument<'a> {
    status: &'a str,
    trigger: &'a str,
    app_version: &'a str,
    host_path: String,
    manifest_path: String,
    detail: String,
    updated_at_unix: u64,
}

/// Best-effort diagnostic for the last registration attempt; never fails
/// the registration itself.
fn write_status(request: &RegistrationRequest, status: &str, detail: String) {
    let doc = StatusDocument {
        status,
        trigger: request.trigger.as_str(),
        app_version: env!("CARGO_PKG_VERSION"),
        host_path: strip_verbatim_prefix(&request.host_exe)
            .to_string_lossy()
            .into_owned(),
        manifest_path: request.manifest_path.to_string_lossy().into_owned(),
        detail,
        updated_at_unix: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs())
            .unwrap_or_default(),
    };
    if let Ok(mut payload) = serde_json::to_vec_pretty(&doc) {
        payload.push(b'\n');
        let _ = write_atomic(&status_path_for(&request.manifest_path), &payload);
    }
}

/// Core registration flow, independent of the real environment.
pub fn register_with(
    request: &RegistrationRequest,
    registry: &mut dyn HostRegistry,
) -> io::Result<RegistrationOutcome> {
    let result = register_inner(request, registry);
    match &result {
        Ok(outcome @ RegistrationOutcome::Registered { .. }) => {
            write_status(request, "registered", outcome.describe())
        }
        Ok(RegistrationOutcome::Pending { .. }) => {
            write_status(request, "pending", pending_detail())
        }
        // A non-owner must not touch shared registration state.
        Ok(RegistrationOutcome::Skipped(_)) => {}
        Err(err) => write_status(request, "failed", format!("failed: {err}")),
    }
    result
}

fn register_inner(
    request: &RegistrationRequest,
    registry: &mut dyn HostRegistry,
) -> io::Result<RegistrationOutcome> {
    if let Some(bad) = request
        .extension_ids
        .iter()
        .find(|id| extension_origin(id).is_none())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid extension ID {bad:?}: expected 32 letters a-p"),
        ));
    }

    let mut current_manifests = Vec::new();
    for path in registry.registered_manifest_paths() {
        push_unique(&mut current_manifests, &path);
    }
    push_unique(&mut current_manifests, &request.manifest_path);

    let ownership = inspect_ownership(&current_manifests, &request.host_exe);
    // Only the installer may take over a registration another live installation owns.
    if request.trigger == RegistrationTrigger::Startup
        && let Some(owner) = ownership.live_foreign_owner
    {
        return Ok(RegistrationOutcome::Skipped(
            SkipReason::OwnedByOtherInstallation { owner },
        ));
    }

    let mut sources = current_manifests;
    for path in &request.origin_sources {
        push_unique(&mut sources, path);
    }
    let source_refs: Vec<&Path> = sources.iter().map(PathBuf::as_path).collect();
    let id_refs: Vec<&str> = request.extension_ids.iter().map(String::as_str).collect();
    let allowed_origins = merge_allowed_origins(&source_refs, &id_refs);
    if allowed_origins.is_empty() {
        return Ok(RegistrationOutcome::Pending {
            manifest_path: request.manifest_path.clone(),
        });
    }

    let doc = ManifestDocument {
        name: NATIVE_HOST_NAME.to_string(),
        description: NATIVE_HOST_DESCRIPTION.to_string(),
        path: strip_verbatim_prefix(&request.host_exe)
            .to_string_lossy()
            .into_owned(),
        host_type: "stdio".to_string(),
        allowed_origins: allowed_origins.clone(),
    };
    let mut payload = serde_json::to_vec_pretty(&doc)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    payload.push(b'\n');
    write_atomic(&request.manifest_path, &payload)?;
    registry.point_to_manifest(&request.manifest_path)?;

    for legacy in &request.remove_after_registration {
        if !same_host_path(legacy, &request.manifest_path) {
            let _ = fs::remove_file(legacy);
        }
    }

    Ok(RegistrationOutcome::Registered {
        manifest_path: request.manifest_path.clone(),
        allowed_origins,
        previous_owner: ownership.previous_owner,
    })
}

/// Process exit code for the installer CLI: clean outcomes (including
/// `Pending`) succeed so install/upgrade continues; real errors fail.
pub fn exit_code_for(result: &io::Result<RegistrationOutcome>) -> u8 {
    match result {
        Ok(_) => 0,
        Err(_) => 1,
    }
}

/// Builds a request with the canonical manifest and the known legacy
/// manifest locations of older HirzPass builds.
fn default_request(
    trigger: RegistrationTrigger,
    host_exe: &Path,
    local_app_data: &Path,
    legacy_manifests: &[PathBuf],
    extension_ids: &[String],
) -> RegistrationRequest {
    let sibling = host_exe.with_file_name(MANIFEST_FILE_NAME);
    let mut origin_sources = legacy_manifests.to_vec();
    origin_sources.push(sibling.clone());
    origin_sources.push(local_app_data.join("HirzPass").join(MANIFEST_FILE_NAME));
    origin_sources.push(
        local_app_data
            .join("Programs")
            .join("HirzPass")
            .join(MANIFEST_FILE_NAME),
    );
    let mut remove_after_registration = legacy_manifests.to_vec();
    remove_after_registration.push(sibling);

    RegistrationRequest {
        trigger,
        host_exe: host_exe.to_path_buf(),
        manifest_path: canonical_manifest_path_for(local_app_data),
        origin_sources,
        remove_after_registration,
        extension_ids: extension_ids.to_vec(),
    }
}

/// Installer entry point (`hirz-native-host.exe --register`).
pub fn register_for_installer(
    host_exe: &Path,
    legacy_manifests: &[PathBuf],
    extension_ids: &[String],
) -> io::Result<RegistrationOutcome> {
    let request = default_request(
        RegistrationTrigger::Installer,
        host_exe,
        &local_app_data()?,
        legacy_manifests,
        extension_ids,
    );
    register_with(&request, &mut CurrentUserRegistry)
}

/// Desktop app startup: repairs the registration only for the installation
/// that owns it, never failing app startup.
pub fn ensure_registered_for_current_app() -> io::Result<RegistrationOutcome> {
    let current_exe = std::env::current_exe()?;
    let host_exe = current_exe.with_file_name(HOST_EXE_NAME);
    if !host_exe.is_file() {
        return Ok(RegistrationOutcome::Skipped(
            SkipReason::HostExecutableMissing(host_exe),
        ));
    }
    let request = default_request(
        RegistrationTrigger::Startup,
        &host_exe,
        &local_app_data()?,
        &[],
        &[],
    );
    register_with(&request, &mut CurrentUserRegistry)
}

/// HKCU registration for Chrome and Edge.
pub struct CurrentUserRegistry;

impl HostRegistry for CurrentUserRegistry {
    fn registered_manifest_paths(&self) -> Vec<PathBuf> {
        [CHROME_REG_SUBKEY, EDGE_REG_SUBKEY]
            .into_iter()
            .filter_map(read_hkcu_default_sz)
            .collect()
    }

    fn point_to_manifest(&mut self, manifest_path: &Path) -> io::Result<()> {
        write_hkcu_default_sz(CHROME_REG_SUBKEY, manifest_path)?;
        write_hkcu_default_sz(EDGE_REG_SUBKEY, manifest_path)
    }
}

#[cfg(windows)]
fn wide_null(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn read_hkcu_default_sz(subkey: &str) -> Option<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr};
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_SZ, RegGetValueW},
    };

    let subkey_w = wide_null(std::ffi::OsStr::new(subkey));
    let mut size: u32 = 0;
    let probe = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            ptr::null(),
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut size,
        )
    };
    if probe != ERROR_SUCCESS || size < 2 {
        return None;
    }
    let mut buf = vec![0u16; (size as usize).div_ceil(2)];
    let mut size = u32::try_from(buf.len() * 2).ok()?;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey_w.as_ptr(),
            ptr::null(),
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    (len > 0).then(|| PathBuf::from(OsString::from_wide(&buf[..len])))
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
fn read_hkcu_default_sz(_subkey: &str) -> Option<PathBuf> {
    None
}

#[cfg(not(windows))]
fn write_hkcu_default_sz(_subkey: &str, _value: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        HostRegistry, ManifestDocument, RegistrationOutcome, RegistrationRequest,
        RegistrationTrigger, SkipReason, canonical_manifest_path_for, exit_code_for,
        extension_origin, merge_allowed_origins, register_with, status_path_for,
    };
    use std::{
        fs, io,
        path::{Path, PathBuf},
    };

    const ID_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const ID_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const ID_C: &str = "cccccccccccccccccccccccccccccccc";

    fn origin(id: &str) -> String {
        format!("chrome-extension://{id}/")
    }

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

        fn file(&self, relative: &str, contents: &str) -> PathBuf {
            let path = self.0.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, contents).unwrap();
            path
        }

        fn canonical(&self) -> PathBuf {
            canonical_manifest_path_for(&self.0)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct FakeRegistry {
        current: Vec<PathBuf>,
        writes: Vec<PathBuf>,
        fail_writes: bool,
    }

    impl HostRegistry for FakeRegistry {
        fn registered_manifest_paths(&self) -> Vec<PathBuf> {
            self.current.clone()
        }

        fn point_to_manifest(&mut self, manifest_path: &Path) -> io::Result<()> {
            if self.fail_writes {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "registry denied",
                ));
            }
            self.writes.push(manifest_path.to_path_buf());
            Ok(())
        }
    }

    fn manifest_json(host_path: &Path, origins: &[String]) -> String {
        serde_json::to_string(&ManifestDocument {
            name: "app.hirz.vault".into(),
            description: "test".into(),
            path: host_path.to_string_lossy().into_owned(),
            host_type: "stdio".into(),
            allowed_origins: origins.to_vec(),
        })
        .unwrap()
    }

    fn read_manifest(path: &Path) -> ManifestDocument {
        serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
    }

    fn read_status(manifest_path: &Path) -> serde_json::Value {
        serde_json::from_str(&fs::read_to_string(status_path_for(manifest_path)).unwrap()).unwrap()
    }

    fn request(
        trigger: RegistrationTrigger,
        host_exe: &Path,
        manifest_path: &Path,
    ) -> RegistrationRequest {
        RegistrationRequest {
            trigger,
            host_exe: host_exe.to_path_buf(),
            manifest_path: manifest_path.to_path_buf(),
            origin_sources: Vec::new(),
            remove_after_registration: Vec::new(),
            extension_ids: Vec::new(),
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
    fn extension_origin_accepts_only_real_extension_ids() {
        assert_eq!(extension_origin(ID_A), Some(origin(ID_A)));
        assert_eq!(
            extension_origin(&format!("chrome-extension://{ID_A}")),
            Some(origin(ID_A))
        );
        assert_eq!(
            extension_origin(&format!(" chrome-extension://{ID_A}/ ")),
            Some(origin(ID_A))
        );
        for invalid in [
            "",
            "chrome-extension://hirzpass/",
            "hirzpass",
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
            "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/path",
            "chrome-extension://*/",
        ] {
            assert_eq!(
                extension_origin(invalid),
                None,
                "{invalid:?} must be rejected"
            );
        }
    }

    #[test]
    fn merge_keeps_valid_origins_in_order_and_never_invents_a_fallback() {
        let dir = TempDir::new("merge");
        let existing = dir.file(
            "existing.json",
            &format!(r#"{{"allowed_origins":["{}"]}}"#, origin(ID_A)),
        );
        let legacy = dir.file(
            "legacy.json",
            &format!(
                r#"{{"allowed_origins":["chrome-extension://hirzpass/","{}","{}"]}}"#,
                origin(ID_B),
                origin(ID_A)
            ),
        );

        let merged = merge_allowed_origins(&[&existing, &legacy], &[ID_C]);
        assert_eq!(merged, vec![origin(ID_A), origin(ID_B), origin(ID_C)]);

        let empty = merge_allowed_origins(
            &[&dir.0.join("missing.json"), &legacy.with_extension("x")],
            &[],
        );
        assert!(
            empty.is_empty(),
            "no placeholder origin may be invented: {empty:?}"
        );
    }

    #[test]
    fn installer_without_valid_extension_id_is_pending_and_clean() {
        let dir = TempDir::new("pending");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let legacy = dir.file(
            "HirzPass/hirz-native-host.json",
            r#"{"allowed_origins":["chrome-extension://hirzpass/"]}"#,
        );
        let canonical = dir.canonical();
        let mut req = request(RegistrationTrigger::Installer, &host, &canonical);
        req.origin_sources = vec![legacy.clone()];
        req.remove_after_registration = vec![legacy.clone()];
        let mut registry = FakeRegistry::default();

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.as_ref().unwrap(),
            &RegistrationOutcome::Pending {
                manifest_path: canonical.clone()
            }
        );
        assert_eq!(
            exit_code_for(&result),
            0,
            "pending must not fail install or upgrade"
        );
        assert!(
            !canonical.exists(),
            "no manifest with a placeholder origin may be written"
        );
        assert!(
            registry.writes.is_empty(),
            "browsers must not be pointed at an unusable manifest"
        );
        assert!(
            legacy.exists(),
            "legacy origins must be kept until a registration succeeds"
        );
        let status = read_status(&canonical);
        assert_eq!(status["status"], "pending");
        assert_eq!(status["trigger"], "installer");
        assert!(
            status["detail"]
                .as_str()
                .unwrap()
                .contains("--extension-id")
        );
    }

    #[test]
    fn installer_registers_valid_ids_and_takes_ownership() {
        let dir = TempDir::new("installer");
        let other_host = dir.file("Other/hirz-native-host.exe", "");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let canonical = dir.canonical();
        dir.file(
            "app.hirz.vault/native-host/hirz-native-host.json",
            &manifest_json(&other_host, &[origin(ID_A)]),
        );
        let legacy = dir.file(
            "HirzPass/hirz-native-host.json",
            &format!(
                r#"{{"allowed_origins":["chrome-extension://hirzpass/","{}"]}}"#,
                origin(ID_B)
            ),
        );
        let mut req = request(RegistrationTrigger::Installer, &host, &canonical);
        req.origin_sources = vec![legacy.clone()];
        req.remove_after_registration = vec![legacy.clone()];
        req.extension_ids = vec![ID_C.to_string()];
        let mut registry = FakeRegistry::default();

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.as_ref().unwrap(),
            &RegistrationOutcome::Registered {
                manifest_path: canonical.clone(),
                allowed_origins: vec![origin(ID_A), origin(ID_B), origin(ID_C)],
                previous_owner: Some(other_host.clone()),
            }
        );
        assert_eq!(exit_code_for(&result), 0);
        let written = read_manifest(&canonical);
        assert_eq!(written.name, "app.hirz.vault");
        assert_eq!(written.host_type, "stdio");
        assert_eq!(written.path, host.to_string_lossy());
        assert_eq!(
            written.allowed_origins,
            vec![origin(ID_A), origin(ID_B), origin(ID_C)]
        );
        assert_eq!(registry.writes, vec![canonical.clone()]);
        assert!(!legacy.exists());
        assert_eq!(read_status(&canonical)["status"], "registered");
    }

    #[test]
    fn invalid_extension_id_fails_visibly_without_writing() {
        let dir = TempDir::new("invalid-id");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let canonical = dir.canonical();
        let mut req = request(RegistrationTrigger::Installer, &host, &canonical);
        req.extension_ids = vec!["hirzpass".to_string()];
        let mut registry = FakeRegistry::default();

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.as_ref().unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        assert_ne!(exit_code_for(&result), 0);
        assert!(!canonical.exists());
        assert!(registry.writes.is_empty());
        assert_eq!(read_status(&canonical)["status"], "failed");
    }

    #[test]
    fn registry_failure_fails_visibly() {
        let dir = TempDir::new("registry-fail");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let canonical = dir.canonical();
        let mut req = request(RegistrationTrigger::Installer, &host, &canonical);
        req.extension_ids = vec![ID_A.to_string()];
        let mut registry = FakeRegistry {
            fail_writes: true,
            ..FakeRegistry::default()
        };

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.as_ref().unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        assert_ne!(exit_code_for(&result), 0);
        let status = read_status(&canonical);
        assert_eq!(status["status"], "failed");
        assert!(
            status["detail"]
                .as_str()
                .unwrap()
                .contains("registry denied")
        );
    }

    #[test]
    fn filesystem_failure_fails_visibly() {
        let dir = TempDir::new("fs-fail");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let blocker = dir.file("blocker", "not a directory");
        let manifest = blocker.join("native-host").join("hirz-native-host.json");
        let mut req = request(RegistrationTrigger::Installer, &host, &manifest);
        req.extension_ids = vec![ID_A.to_string()];
        let mut registry = FakeRegistry::default();

        let result = register_with(&req, &mut registry);

        assert!(result.is_err());
        assert_ne!(exit_code_for(&result), 0);
        assert!(registry.writes.is_empty());
    }

    #[test]
    fn startup_never_overwrites_another_live_installation() {
        let dir = TempDir::new("startup-foreign");
        let owner = dir.file("Newer/hirz-native-host.exe", "");
        let host = dir.file("Older/hirz-native-host.exe", "");
        let canonical = dir.file(
            "app.hirz.vault/native-host/hirz-native-host.json",
            &manifest_json(&owner, &[origin(ID_A)]),
        );
        let before = fs::read(&canonical).unwrap();
        let mut req = request(RegistrationTrigger::Startup, &host, &canonical);
        req.extension_ids = vec![ID_B.to_string()];
        let mut registry = FakeRegistry {
            current: vec![canonical.clone()],
            ..FakeRegistry::default()
        };

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.as_ref().unwrap(),
            &RegistrationOutcome::Skipped(SkipReason::OwnedByOtherInstallation {
                owner: owner.clone()
            })
        );
        assert_eq!(
            fs::read(&canonical).unwrap(),
            before,
            "manifest must stay untouched"
        );
        assert!(registry.writes.is_empty());
        assert!(
            !status_path_for(&canonical).exists(),
            "a non-owner must not write shared state"
        );
    }

    #[test]
    fn startup_respects_an_owner_named_only_by_the_registry() {
        let dir = TempDir::new("startup-registry-owner");
        let owner = dir.file("Installed/hirz-native-host.exe", "");
        let host = dir.file("Dev/hirz-native-host.exe", "");
        let registered = dir.file(
            "Installed/hirz-native-host.json",
            &manifest_json(&owner, &[origin(ID_A)]),
        );
        let canonical = dir.canonical();
        let req = request(RegistrationTrigger::Startup, &host, &canonical);
        let mut registry = FakeRegistry {
            current: vec![registered.clone()],
            ..FakeRegistry::default()
        };

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.unwrap(),
            RegistrationOutcome::Skipped(SkipReason::OwnedByOtherInstallation { owner })
        );
        assert!(!canonical.exists());
        assert!(registry.writes.is_empty());
    }

    #[test]
    fn startup_refreshes_its_own_installation() {
        let dir = TempDir::new("startup-own");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let canonical = dir.file(
            "app.hirz.vault/native-host/hirz-native-host.json",
            &manifest_json(&host, &[origin(ID_A)]),
        );
        let req = request(RegistrationTrigger::Startup, &host, &canonical);
        let mut registry = FakeRegistry {
            current: vec![canonical.clone()],
            ..FakeRegistry::default()
        };

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.unwrap(),
            RegistrationOutcome::Registered {
                manifest_path: canonical.clone(),
                allowed_origins: vec![origin(ID_A)],
                previous_owner: None,
            }
        );
        assert_eq!(
            read_manifest(&canonical).allowed_origins,
            vec![origin(ID_A)]
        );
        assert_eq!(registry.writes, vec![canonical.clone()]);
    }

    #[test]
    fn startup_takes_over_when_the_previous_owner_is_gone() {
        let dir = TempDir::new("startup-orphan");
        let gone = dir.0.join("Uninstalled").join("hirz-native-host.exe");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let canonical = dir.file(
            "app.hirz.vault/native-host/hirz-native-host.json",
            &manifest_json(&gone, &[origin(ID_A)]),
        );
        let req = request(RegistrationTrigger::Startup, &host, &canonical);
        let mut registry = FakeRegistry::default();

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.unwrap(),
            RegistrationOutcome::Registered {
                manifest_path: canonical.clone(),
                allowed_origins: vec![origin(ID_A)],
                previous_owner: Some(gone),
            }
        );
        assert_eq!(read_manifest(&canonical).path, host.to_string_lossy());
    }

    #[test]
    fn startup_without_valid_extension_id_is_pending() {
        let dir = TempDir::new("startup-pending");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let canonical = dir.canonical();
        let req = request(RegistrationTrigger::Startup, &host, &canonical);
        let mut registry = FakeRegistry::default();

        let result = register_with(&req, &mut registry);

        assert_eq!(
            result.unwrap(),
            RegistrationOutcome::Pending {
                manifest_path: canonical.clone()
            }
        );
        assert!(!canonical.exists());
        assert!(registry.writes.is_empty());
        assert_eq!(read_status(&canonical)["trigger"], "startup");
    }

    #[cfg(windows)]
    #[test]
    fn ownership_check_ignores_path_case_and_separators() {
        let dir = TempDir::new("startup-case");
        let host = dir.file("HirzPass/hirz-native-host.exe", "");
        let shouted = PathBuf::from(host.to_string_lossy().to_uppercase().replace('\\', "/"));
        let canonical = dir.file(
            "app.hirz.vault/native-host/hirz-native-host.json",
            &manifest_json(&shouted, &[origin(ID_A)]),
        );
        let req = request(RegistrationTrigger::Startup, &host, &canonical);
        let mut registry = FakeRegistry::default();

        let result = register_with(&req, &mut registry).unwrap();

        assert!(matches!(
            result,
            RegistrationOutcome::Registered {
                previous_owner: None,
                ..
            }
        ));
    }

    #[test]
    fn exit_codes_separate_clean_outcomes_from_failures() {
        let path = PathBuf::from("manifest.json");
        assert_eq!(
            exit_code_for(&Ok(RegistrationOutcome::Pending {
                manifest_path: path.clone()
            })),
            0
        );
        assert_eq!(
            exit_code_for(&Ok(RegistrationOutcome::Registered {
                manifest_path: path,
                allowed_origins: vec![origin(ID_A)],
                previous_owner: None,
            })),
            0
        );
        assert_eq!(exit_code_for(&Err(io::Error::other("boom"))), 1);
    }
}
