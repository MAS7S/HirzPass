fn main() {
    #[cfg(windows)]
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(
                tauri_build::WindowsAttributes::new().window_icon_path("icons/icon.ico"),
            )
            .app_manifest(tauri_build::AppManifest::new().commands(&[
                "open_website",
                "read_store",
                "write_store",
                "legacy_available",
                "legacy_backup",
                "hello_enroll",
                "hello_assert",
                "verify_device",
                "copy_secret",
                "clear_clipboard",
                "set_capture_allowed",
                "sign_in_google",
                "choose_backup_directory",
                "backup_directory_permission",
                "write_device_backup",
                "save_backup",
            ])),
    )
    .expect("could not configure Hirz permissions");
}
