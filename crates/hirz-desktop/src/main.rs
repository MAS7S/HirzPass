#![deny(unsafe_code)]
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[cfg(windows)]
#[allow(unsafe_code)]
mod windows_hello;

mod cloud;
mod google_oauth;
mod menu;
#[cfg(windows)]
mod updates;

use std::{
    env,
    path::PathBuf,
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

use eframe::egui::{self, Color32, Id, RichText, TextEdit};
use serde::{Deserialize, Serialize};
use vault_core::{BackupRecord, PasswordOptions, RecordPayload, Vault, generate_password};
use vault_desktop_store::{DesktopVault, PortableVault};
use zeroize::{Zeroize, Zeroizing};

const PASSWORD_COPIED: &str = "Password copied for 15 seconds.";
const IDLE: Duration = Duration::from_secs(300);
const COPY: Duration = Duration::from_secs(15);
const COPIED: Duration = Duration::from_secs(2);

fn main() -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([900.0, 660.0])
            .with_min_inner_size([530.0, 440.0])
            .with_icon(
                eframe::icon_data::from_png_bytes(include_bytes!(
                    "../../../web/icons/vault-192.png"
                ))
                .unwrap_or_default(),
            ),
        ..Default::default()
    };
    eframe::run_native(
        "HirzPass",
        options,
        Box::new(|creation| {
            let mut visuals = egui::Visuals::dark();
            visuals.panel_fill = Color32::from_rgb(21, 24, 39);
            visuals.selection.bg_fill = Color32::from_rgb(91, 74, 181);
            creation.egui_ctx.set_visuals(visuals);
            let mut app = Hirz::new();
            app.google_logo = eframe::icon_data::from_png_bytes(include_bytes!(
                "../../../android/app/src/main/res/drawable/hirz_google.png"
            ))
            .ok()
            .map(|icon| {
                creation.egui_ctx.load_texture(
                    "google-g",
                    egui::ColorImage::from_rgba_unmultiplied(
                        [icon.width as usize, icon.height as usize],
                        &icon.rgba,
                    ),
                    egui::TextureOptions::LINEAR,
                )
            });
            #[cfg(windows)]
            app.check_updates(&creation.egui_ctx);
            Ok(Box::new(app))
        }),
    )
}

fn private_directory() -> Option<PathBuf> {
    if cfg!(windows) {
        return env::var_os("LOCALAPPDATA").map(|base| PathBuf::from(base).join("Hirz"));
    }
    env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .map(|base| base.join("hirz"))
}

#[derive(Default, Serialize, Deserialize)]
struct Account {
    #[serde(default)]
    title: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    categories: Vec<String>,
}

impl Drop for Account {
    fn drop(&mut self) {
        self.title.zeroize();
        self.username.zeroize();
        self.password.zeroize();
        self.url.zeroize();
        self.notes.zeroize();
        self.categories.zeroize();
    }
}

struct Draft {
    id: Option<String>,
    account: Account,
    categories: Zeroizing<String>,
    delete: bool,
}

#[derive(Default, PartialEq)]
enum Screen {
    #[default]
    Welcome,
    Unlock,
    Import,
    Recover,
    Settings,
    Security,
    Browse,
    Tools,
    Profile,
    ImportItems,
    Vault,
    Cloud,
}

enum CloudResult {
    Account(Arc<cloud::Session>),
    Invitations(Vec<cloud::Invitation>),
    Vault(DesktopVault),
}

type CloudJobResult = Result<CloudResult, String>;

#[derive(Clone, Copy, Default, PartialEq, Deserialize, Serialize)]
enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

impl Theme {
    fn apply(self, ctx: &egui::Context) {
        ctx.set_theme(match self {
            Self::System => egui::ThemePreference::System,
            Self::Light => egui::ThemePreference::Light,
            Self::Dark => egui::ThemePreference::Dark,
        });
    }
}

struct Hirz {
    directory: Option<PathBuf>,
    session: Option<DesktopVault>,
    screen: Screen,
    status: String,
    password: Zeroizing<String>,
    next: Zeroizing<String>,
    confirmation: Zeroizing<String>,
    recovery: Zeroizing<String>,
    shown_recovery: Option<Zeroizing<String>>,
    path: String,
    backup_path: String,
    theme: Theme,
    #[cfg(windows)]
    update_job: Option<mpsc::Receiver<Result<Option<updates::Update>, String>>>,
    #[cfg(windows)]
    update: Option<updates::Update>,
    generated: Zeroizing<String>,
    google_logo: Option<egui::TextureHandle>,
    cloud_email: String,
    cloud_oauth: String,
    invite_email: String,
    cloud_account: Option<Arc<cloud::Session>>,
    invitations: Vec<cloud::Invitation>,
    cloud_job: Option<mpsc::Receiver<CloudJobResult>>,
    search: Zeroizing<String>,
    draft: Option<Draft>,
    delete_confirm: bool,
    last_activity: Instant,
    clipboard: Option<(Instant, Zeroizing<String>)>,
    #[cfg(windows)]
    hello_credential: Option<(Vec<u8>, [u8; 32])>,
}

impl Hirz {
    fn new() -> Self {
        let directory = private_directory();
        #[cfg(windows)]
        let hello_credential = directory
            .as_deref()
            .and_then(|dir| DesktopVault::device_credential(dir).ok().flatten());
        let theme = directory
            .as_ref()
            .and_then(|directory| std::fs::read(directory.join("ui-theme.json")).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            directory,
            session: None,
            screen: Screen::Welcome,
            status: String::new(),
            password: Zeroizing::default(),
            next: Zeroizing::default(),
            confirmation: Zeroizing::default(),
            recovery: Zeroizing::default(),
            shown_recovery: None,
            path: String::new(),
            backup_path: String::new(),
            theme,
            #[cfg(windows)]
            update_job: None,
            #[cfg(windows)]
            update: None,
            generated: Zeroizing::default(),
            google_logo: None,
            cloud_email: String::new(),
            cloud_oauth: String::new(),
            invite_email: String::new(),
            cloud_account: None,
            invitations: Vec::new(),
            cloud_job: None,
            search: Zeroizing::default(),
            draft: None,
            delete_confirm: false,
            last_activity: Instant::now(),
            clipboard: None,
            #[cfg(windows)]
            hello_credential,
        }
    }

    fn clear_credentials(&mut self) {
        self.password.zeroize();
        self.next.zeroize();
        self.confirmation.zeroize();
        self.recovery.zeroize();
        self.shown_recovery = None;
        self.generated.zeroize();
        self.delete_confirm = false;
    }

    fn show(&mut self, screen: Screen) {
        self.clear_credentials();
        self.status.clear();
        self.screen = screen;
    }

    fn lock(&mut self) {
        self.clear_clipboard();
        self.draft = None;
        self.search.zeroize();
        self.session = None;
        self.show(Screen::Unlock);
        #[cfg(windows)]
        self.refresh_hello();
    }

    fn clear_clipboard(&mut self) {
        if let Some((_, copied)) = self.clipboard.take()
            && let Ok(mut clipboard) = arboard::Clipboard::new()
            && let Ok(current) = clipboard.get_text()
        {
            let current = Zeroizing::new(current);
            if current.as_str() == copied.as_str() {
                let _ = clipboard.clear();
            }
        }
    }

    fn copy(&mut self, secret: &str, copied: &str) {
        self.clear_clipboard();
        match arboard::Clipboard::new()
            .and_then(|mut clipboard| copy_secret(&mut clipboard, secret))
        {
            Ok(()) => {
                self.clipboard = Some((Instant::now(), Zeroizing::new(secret.to_owned())));
                self.status = copied.into();
            }
            Err(_) => self.status = "Clipboard access was unavailable.".into(),
        }
    }

    #[cfg(windows)]
    fn check_updates(&mut self, ctx: &egui::Context) {
        let Some(directory) = self.directory.clone().filter(|_| updates::enabled()) else {
            return;
        };
        let (sender, receiver) = mpsc::channel();
        self.update_job = Some(receiver);
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let _ = sender.send(updates::check(&directory).map_err(|error| error.to_string()));
            ctx.request_repaint();
        });
    }

    #[cfg(windows)]
    fn update_controls(&mut self, ui: &mut egui::Ui) {
        if let Some(update) = &self.update {
            if ui
                .button(format!("Install verified update {}", update.version))
                .clicked()
            {
                match updates::run_verified(update) {
                    Ok(()) => ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close),
                    Err(_) => self.status = "The verified update could not be started.".into(),
                }
            }
        } else if self.update_job.is_none()
            && updates::enabled()
            && ui.button("Check for updates").clicked()
        {
            self.check_updates(ui.ctx());
        }
    }

    fn welcome(&mut self, ui: &mut egui::Ui) {
        menu::section_title(ui, "Your private vault");
        #[cfg(windows)]
        self.update_controls(ui);
        ui.label("Start with your Google account, or open a vault already saved on this device.");
        ui.add_space(10.0);
        let google = ui
            .horizontal(|ui| {
                if let Some(logo) = &self.google_logo {
                    ui.image((logo.id(), egui::vec2(19.0, 19.0)));
                }
                ui.button("Continue with Google").clicked()
            })
            .inner;
        if google {
            self.show(Screen::Cloud);
            if cloud::uses_bundled_google_configuration() {
                self.start_google(ui.ctx());
            }
        }
        if ui.button("Open a local vault").clicked() {
            self.show(Screen::Unlock);
        }
    }

    fn nav(&mut self, ui: &mut egui::Ui, compact: bool) {
        use menu::Icon;
        let items = [
            (Icon::Home, "Home", Screen::Vault),
            (Icon::Grid, "Browse", Screen::Browse),
            (Icon::Tools, "Tools", Screen::Tools),
            (Icon::Person, "Profile", Screen::Profile),
        ];
        let entries = |ui: &mut egui::Ui| {
            for (glyph, label, page) in items {
                ui.horizontal(|ui| {
                    menu::icon(ui, glyph);
                    let selected = self.screen == page;
                    if ui.selectable_label(selected, label).clicked() {
                        self.show(page);
                    }
                });
            }
        };
        if compact {
            ui.horizontal_wrapped(entries);
        } else {
            entries(ui);
        }
    }

    fn profile_view(&mut self, ui: &mut egui::Ui) {
        use menu::Icon;
        menu::section_title(ui, "Profile");
        ui.label(
            self.cloud_account
                .as_ref()
                .map_or("Local vault", |account| account.email.as_str()),
        );
        ui.add_space(10.0);
        if menu::entry(ui, Icon::Settings, "Settings", None) {
            self.show(Screen::Settings);
        }
        if menu::entry(ui, Icon::Person, "Switch account", None) {
            self.lock();
            self.cloud_account = None;
            self.invitations.clear();
            self.show(Screen::Welcome);
        }
        if menu::entry(ui, Icon::Key, "Lock app", None) {
            self.lock();
        }
    }

    fn browse(&mut self, ui: &mut egui::Ui) {
        use menu::Icon;
        menu::section_title(ui, "Browse");
        if menu::entry(ui, Icon::Key, "Passwords", None) {
            self.show(Screen::Vault);
        }
        ui.horizontal_wrapped(|ui| {
            for (glyph, label) in [
                (Icon::Key, "Passkeys"),
                (Icon::Security, "Secure notes"),
                (Icon::Grid, "Credit cards"),
                (Icon::Person, "Contact info"),
                (Icon::Import, "Documents"),
                (Icon::Person, "Shared items"),
                (Icon::Grid, "Folders"),
                (Icon::Import, "Trash"),
            ] {
                menu::entry(ui, glyph, label, Some("Coming soon"));
            }
        });
    }

    fn tools_view(&mut self, ui: &mut egui::Ui) {
        use menu::Icon;
        menu::section_title(ui, "Tools");
        if menu::entry(ui, Icon::Key, "Generate password", None) {
            if let Ok(bytes) = generate_password(&PasswordOptions::default())
                && let Ok(text) = std::str::from_utf8(&bytes)
            {
                self.generated.zeroize();
                self.generated.push_str(text);
            }
        }
        if !self.generated.is_empty() {
            ui.monospace(self.generated.as_str());
            if ui.button("Copy generated password").clicked() {
                let generated = Zeroizing::new(self.generated.to_string());
                self.copy(&generated, PASSWORD_COPIED);
            }
        }
        ui.horizontal_wrapped(|ui| {
            for label in [
                "Data breach scanner",
                "Password health",
                "Emergency access",
                "Authenticator",
            ] {
                menu::entry(ui, Icon::Security, label, Some("Coming soon"));
            }
        });
    }

    fn settings_hub(&mut self, ui: &mut egui::Ui) {
        use menu::Icon;
        menu::section_title(ui, "Settings");
        ui.label("Appearance");
        let previous = self.theme;
        ui.horizontal(|ui| {
            menu::icon(ui, Icon::Settings);
            ui.label("Theme");
            for (label, theme) in [
                ("System", Theme::System),
                ("Light", Theme::Light),
                ("Dark", Theme::Dark),
            ] {
                ui.selectable_value(&mut self.theme, theme, label);
            }
        });
        if self.theme != previous {
            self.theme.apply(ui.ctx());
            if let Some(directory) = &self.directory
                && let Ok(bytes) = serde_json::to_vec(&self.theme)
                && std::fs::write(directory.join("ui-theme.json"), bytes).is_err()
            {
                self.status = "The theme is active but could not be saved.".into();
            }
        }
        menu::entry(ui, Icon::Grid, "Language", Some("Coming soon"));
        ui.separator();
        ui.label("Security and data");
        if menu::entry(ui, Icon::Security, "Security", None) {
            self.show(Screen::Security);
        }
        if menu::entry(ui, Icon::Key, "Reset recovery code", None) {
            self.show(Screen::Security);
        }
        if menu::entry(ui, Icon::Import, "Import items", None) {
            self.show(Screen::ImportItems);
        }
        if menu::entry(ui, Icon::Security, "Clear copied item data", None) {
            self.clear_clipboard();
            self.status = "HirzPass clipboard data cleared.".into();
        }
        menu::entry(ui, Icon::Key, "Autofill", Some("Coming soon"));
        menu::entry(ui, Icon::Security, "Authenticator", Some("Coming soon"));
        menu::entry(
            ui,
            Icon::Security,
            "Multi-factor authentication (MFA)",
            Some("Coming soon"),
        );
    }

    fn import_items_view(&mut self, ui: &mut egui::Ui) {
        menu::section_title(ui, "Import items");
        ui.label("Add items from an encrypted HirzPass backup to this vault.");
        self.file_field(ui, false);
        password_field(ui, "Backup master password", &mut self.password);
        if ui.button("Import encrypted items").clicked()
            && let Some(vault) = self.session.as_mut()
        {
            let result = PortableVault::read(&PathBuf::from(self.path.trim()))
                .and_then(|source| vault.import_items(source, self.password.as_bytes()));
            self.password.zeroize();
            match result {
                Ok(count) => {
                    self.show(Screen::Vault);
                    self.status = format!("Imported {count} items.");
                    self.backup_after_change();
                }
                Err(error) => self.status = error.to_string(),
            }
        }
        if ui.button("Back to settings").clicked() {
            self.show(Screen::Settings);
        }
    }

    fn unlock_view(&mut self, ui: &mut egui::Ui) {
        let Some(directory) = self.directory.clone() else {
            ui.label("HirzPass could not locate your private application data directory.");
            return;
        };
        let exists = match directory.join("vault.json").try_exists() {
            Ok(value) => value,
            Err(_) => {
                ui.label("HirzPass could not inspect the private vault directory.");
                return;
            }
        };
        ui.heading(if exists {
            "Unlock your vault"
        } else {
            "Create your vault"
        });
        ui.label("Your vault lives in this app’s private data folder.");
        password_field(ui, "Master password", &mut self.password);
        if !exists {
            password_field(ui, "Confirm master password", &mut self.confirmation);
            ui.label("Use at least 15 characters.");
        }
        ui.horizontal(|ui| {
            if ui
                .button(if exists { "Unlock" } else { "Create vault" })
                .clicked()
            {
                if !exists && *self.password != *self.confirmation {
                    self.status = "The passwords do not match.".into();
                } else {
                    let result = if exists {
                        DesktopVault::open(&directory, self.password.as_bytes())
                    } else {
                        DesktopVault::create(&directory, self.password.as_bytes())
                    };
                    self.opened(result);
                }
            }
            if !exists && ui.button("Import encrypted backup").clicked() {
                self.show(Screen::Import);
            }
            #[cfg(windows)]
            if exists
                && windows_hello::available()
                && let Some((credential, salt)) = self.hello_credential.as_ref()
                && ui.button("Unlock with Windows Hello").clicked()
            {
                let result = windows_hello::assertion(credential, *salt)
                    .map_err(vault_desktop_store::StoreError::from)
                    .and_then(|secret| {
                        DesktopVault::open_with_device(&directory, credential, &secret[..])
                    });
                self.opened(result);
            }
            if exists && ui.button("Recover vault").clicked() {
                self.show(Screen::Recover);
            }
        });
        if ui.button("Firebase account and cloud vault").clicked() {
            self.show(Screen::Cloud);
        }
    }

    fn opened(&mut self, result: Result<DesktopVault, vault_desktop_store::StoreError>) {
        self.clear_credentials();
        match result {
            Ok(vault) => {
                let has_recovery = vault.has_recovery();
                self.session = Some(vault);
                #[cfg(windows)]
                self.refresh_hello();
                self.show(Screen::Vault);
                if !has_recovery {
                    self.status = "Set up a recovery key in Security.".into();
                }
                self.last_activity = Instant::now();
            }
            Err(error) => self.status = error.to_string(),
        }
    }

    fn file_field(&mut self, ui: &mut egui::Ui, export: bool) {
        ui.horizontal(|ui| {
            ui.label("Backup file");
            ui.text_edit_singleline(&mut self.path);
            #[cfg(windows)]
            if ui.button("Browse…").clicked() {
                let picker = rfd::FileDialog::new().add_filter("HirzPass encrypted backup", &["json"]);
                let path = if export {
                    picker.set_file_name("hirz-backup.json").save_file()
                } else {
                    picker.pick_file()
                };
                if let Some(path) = path {
                    self.path = path.to_string_lossy().into_owned();
                }
            }
            #[cfg(not(windows))]
            let _ = export;
        });
    }

    fn recovery_view(&mut self, ui: &mut egui::Ui, importing: bool) {
        let Some(directory) = self.directory.clone() else {
            return;
        };
        ui.heading(if importing {
            "Import an encrypted vault"
        } else {
            "Recover your vault"
        });
        if importing {
            self.file_field(ui, false);
        }
        password_field(ui, "Recovery key", &mut self.recovery);
        password_field(ui, "New master password", &mut self.next);
        password_field(ui, "Confirm new password", &mut self.confirmation);
        if importing {
            ui.separator();
            password_field(
                ui,
                "Original master password (instead of recovery key)",
                &mut self.password,
            );
        }
        ui.horizontal(|ui| {
            if ui
                .button(if importing {
                    "Import"
                } else {
                    "Reset password"
                })
                .clicked()
            {
                let result = (|| {
                    let source = importing
                        .then(|| PortableVault::read(&PathBuf::from(self.path.trim())))
                        .transpose()?;
                    if self.recovery.is_empty() && importing {
                        return DesktopVault::import_portable(
                            &directory,
                            self.password.as_bytes(),
                            source.expect("import requires a file"),
                        );
                    }
                    if *self.next != *self.confirmation {
                        return Err(
                            vault_core::VaultError::InvalidInput("passwords do not match").into(),
                        );
                    }
                    DesktopVault::recover(&directory, &self.recovery, self.next.as_bytes(), source)
                })();
                let recovered = result.is_ok() && !self.recovery.is_empty();
                self.opened(result);
                if recovered {
                    self.backup_after_change();
                }
            }
            if ui.button("Back").clicked() {
                self.show(Screen::Unlock);
            }
        });
    }

    fn vault_view(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.heading("Accounts");
            if ui
                .add_enabled(self.draft.is_none(), egui::Button::new("New account"))
                .clicked()
            {
                self.draft = Some(Draft {
                    id: None,
                    account: Account::default(),
                    categories: Zeroizing::default(),
                    delete: false,
                });
            }
            if ui
                .add_enabled(self.draft.is_none(), egui::Button::new("Security"))
                .clicked()
            {
                self.show(Screen::Security);
            }
            if ui.button("Lock vault").clicked() {
                self.lock();
            }
        });
        show_sensitive(
            ui,
            TextEdit::singleline(&mut *self.search).hint_text("Search accounts and categories"),
        );
        ui.separator();
        let Some(vault) = &self.session else { return };
        let filter = Zeroizing::new(self.search.to_lowercase());
        let mut selected = None;
        let mut copied = None;
        egui::ScrollArea::vertical().show(ui, |ui| {
            for row in vault.records() {
                let Ok(RecordPayload::Active(payload)) =
                    vault.vault().open_record(&row.id, &row.envelope)
                else {
                    continue;
                };
                let Ok(account) = serde_json::from_slice::<Account>(&payload) else {
                    ui.label("An encrypted account could not be read.");
                    continue;
                };
                if !filter.is_empty()
                    && ![
                        account.title.as_str(),
                        account.username.as_str(),
                        account.url.as_str(),
                    ]
                    .into_iter()
                    .chain(account.categories.iter().map(String::as_str))
                    .any(|text| Zeroizing::new(text.to_lowercase()).contains(filter.as_str()))
                {
                    continue;
                }
                ui.group(|ui| {
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label(RichText::new(&account.title).strong());
                            if !account.username.is_empty() {
                                ui.label(&account.username);
                            }
                            if !account.categories.is_empty() {
                                ui.label(Zeroizing::new(account.categories.join(" · ")).as_str());
                            }
                        });
                        if ui
                            .add_enabled(self.draft.is_none(), egui::Button::new("Edit"))
                            .clicked()
                        {
                            selected = Some(row.id.clone());
                        }
                        if !account.password.is_empty() && ui.button("Copy password").clicked() {
                            copied = Some(Zeroizing::new(account.password.clone()));
                        }
                    });
                });
            }
        });
        if let Some(secret) = copied {
            self.copy(&secret, PASSWORD_COPIED);
        }
        if let Some(id) = selected
            && let Some(vault) = &self.session
            && let Some(row) = vault.records().iter().find(|row| row.id == id)
            && let Ok(RecordPayload::Active(payload)) =
                vault.vault().open_record(&id, &row.envelope)
            && let Ok(account) = serde_json::from_slice::<Account>(&payload)
        {
            self.draft = Some(Draft {
                id: Some(id),
                categories: Zeroizing::new(account.categories.join(", ")),
                account,
                delete: false,
            });
        }
    }

    fn editor(&mut self, ctx: &egui::Context) {
        let Some(mut draft) = self.draft.take() else {
            return;
        };
        let mut open = true;
        let mut save = false;
        let mut erase = false;
        egui::Window::new(if draft.id.is_some() {
            "Edit account"
        } else {
            "New account"
        })
        .id(Id::new("account_editor"))
        .open(&mut open)
        .collapsible(false)
        .show(ctx, |ui| {
            field(ui, "Title", &mut draft.account.title);
            field(ui, "Username", &mut draft.account.username);
            password_field(ui, "Password", &mut draft.account.password);
            if ui.button("Generate secure password").clicked() {
                match generate_password(&PasswordOptions::default()) {
                    Ok(password) => {
                        draft.account.password.zeroize();
                        if let Ok(text) = std::str::from_utf8(&password) {
                            draft.account.password.push_str(text);
                        }
                    }
                    Err(_) => self.status = "Password generation failed.".into(),
                }
            }
            field(ui, "Website", &mut draft.account.url);
            field(ui, "Categories (comma separated)", &mut draft.categories);
            ui.label("Notes");
            show_sensitive(ui, TextEdit::multiline(&mut draft.account.notes));
            ui.horizontal(|ui| {
                save = ui.button("Save account").clicked();
                if draft.id.is_some() {
                    ui.checkbox(&mut draft.delete, "Confirm deletion");
                    erase = ui
                        .add_enabled(draft.delete, egui::Button::new("Delete account"))
                        .clicked();
                }
            });
        });
        if save || erase {
            match self.save_draft(&mut draft, erase) {
                Ok(()) => {
                    self.status = if erase {
                        "Account deleted."
                    } else {
                        "Account saved."
                    }
                    .into();
                    self.backup_after_change();
                    return;
                }
                Err(error) => self.status = error.to_string(),
            }
        }
        if open {
            self.draft = Some(draft);
        }
    }

    fn save_draft(
        &mut self,
        draft: &mut Draft,
        erase: bool,
    ) -> Result<(), vault_desktop_store::StoreError> {
        let vault = self
            .session
            .as_mut()
            .ok_or(vault_core::VaultError::Locked)?;
        let mut records = vault.records().to_vec();
        if erase {
            if let Some(id) = &draft.id {
                records.retain(|row| &row.id != id);
            }
        } else {
            if draft.account.title.trim().is_empty() {
                return Err(vault_core::VaultError::InvalidInput("enter an account title").into());
            }
            let id = match &draft.id {
                Some(id) => id.clone(),
                None => Vault::new_record_id()?,
            };
            draft.account.categories.zeroize();
            draft.account.categories = draft
                .categories
                .split([',', '،'])
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_owned)
                .collect();
            let previous = records.iter().position(|row| row.id == id);
            let revision = previous.map_or(Ok(1), |index| {
                records[index].envelope.revision.checked_add(1).ok_or(
                    vault_core::VaultError::InvalidInput("account revision limit reached"),
                )
            })?;
            let json = Zeroizing::new(serde_json::to_vec(&draft.account)?);
            let envelope = vault.vault().seal_record(&id, revision, &json)?;
            let row = BackupRecord { id, envelope };
            if let Some(index) = previous {
                records[index] = row;
            } else {
                records.push(row);
            }
        }
        vault.commit(records)
    }

    fn cloud_task(
        &mut self,
        ctx: &egui::Context,
        task: impl FnOnce() -> CloudJobResult + Send + 'static,
    ) {
        if self.cloud_job.is_some() {
            return;
        }
        self.status = "Working with Firebase…".into();
        let (sender, receiver) = mpsc::channel();
        self.cloud_job = Some(receiver);
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let _ = sender.send(task());
            ctx.request_repaint();
        });
    }

    fn finish_cloud_task(&mut self) {
        let Some(job) = &self.cloud_job else { return };
        let result = match job.try_recv() {
            Ok(result) => result,
            Err(mpsc::TryRecvError::Empty) => return,
            Err(mpsc::TryRecvError::Disconnected) => Err("Cloud operation interrupted.".into()),
        };
        self.cloud_job = None;
        match result {
            Ok(CloudResult::Account(account)) => {
                self.status = format!("Signed in to Firebase as {}.", account.email);
                self.cloud_account = Some(account);
            }
            Ok(CloudResult::Invitations(rows)) => {
                self.invitations = rows;
                self.status = "Invitation statuses updated.".into();
            }
            Ok(CloudResult::Vault(vault)) => {
                self.opened(Ok(vault));
                self.status =
                    "Encrypted cloud vault downloaded. Set up a recovery key on this device."
                        .into();
            }
            Err(error) => self.status = error,
        }
    }

    fn start_google(&mut self, ctx: &egui::Context) {
        let path = PathBuf::from(self.cloud_oauth.trim());
        self.password.zeroize();
        self.cloud_task(ctx, move || {
            cloud::Session::sign_in_google(&path)
                .map(|account| CloudResult::Account(Arc::new(account)))
                .map_err(|error| error.to_string())
        });
    }

    fn cloud_view(&mut self, ui: &mut egui::Ui) {
        ui.heading("Firebase account");
        if self.cloud_job.is_some() {
            ui.spinner();
            return;
        }
        if let Some(account) = self.cloud_account.clone() {
            ui.label(&account.email);
            if ui.button("Sign out of Firebase").clicked() {
                self.cloud_account = None;
                self.invitations.clear();
                self.clear_credentials();
                self.status = "Signed out of Firebase.".into();
                return;
            }
            let existing = self
                .directory
                .as_ref()
                .is_some_and(|dir| dir.join("vault.json").exists());
            ui.separator();
            ui.heading("Cloud vault");
            if existing {
                ui.label("This device already has a vault. Cloud download is available before creating a local vault.");
            } else {
                ui.label(
                    "Download an encrypted copy and open it using the vault’s master password.",
                );
                password_field(ui, "Vault master password", &mut self.password);
                if ui.button("Download cloud vault").clicked()
                    && let Some(directory) = self.directory.clone()
                {
                    let password = std::mem::take(&mut self.password);
                    let account = Arc::clone(&account);
                    self.cloud_task(ui.ctx(), move || {
                        let source = account.download().map_err(|error| error.to_string())?;
                        DesktopVault::import_encrypted_records(
                            &directory,
                            password.as_bytes(),
                            source.header,
                            source.records,
                        )
                        .map(CloudResult::Vault)
                        .map_err(|error| error.to_string())
                    });
                }
            }
            if account.administrator && self.cloud_job.is_none() {
                ui.separator();
                ui.heading("Manage access");
                field(ui, "Email to invite", &mut self.invite_email);
                if ui.button("Approve email").clicked() {
                    let email = std::mem::take(&mut self.invite_email);
                    let account = Arc::clone(&account);
                    self.cloud_task(ui.ctx(), move || {
                        account
                            .set_access(&email, true)
                            .and_then(|()| account.list_access())
                            .map(CloudResult::Invitations)
                            .map_err(|error| error.to_string())
                    });
                }
                if ui.button("Refresh invitations").clicked() {
                    let account = Arc::clone(&account);
                    self.cloud_task(ui.ctx(), move || {
                        account
                            .list_access()
                            .map(CloudResult::Invitations)
                            .map_err(|error| error.to_string())
                    });
                }
                let mut change = None;
                for row in &self.invitations {
                    ui.group(|ui| {
                        ui.label(&row.email);
                        ui.label(if !row.active {
                            "Access revoked"
                        } else if row.first_access {
                            "First sign-in recorded"
                        } else {
                            "Invitation pending"
                        });
                        if ui
                            .button(if row.active {
                                "Revoke access"
                            } else {
                                "Restore access"
                            })
                            .clicked()
                        {
                            change = Some((row.email.clone(), !row.active));
                        }
                    });
                }
                if let Some((email, active)) = change {
                    self.cloud_task(ui.ctx(), move || {
                        account
                            .set_access(&email, active)
                            .and_then(|()| account.list_access())
                            .map(CloudResult::Invitations)
                            .map_err(|error| error.to_string())
                    });
                }
            }
        } else {
            ui.label("Use an invited, verified account. Your vault master password stays on this device.");
            field(ui, "Firebase email", &mut self.cloud_email);
            password_field(ui, "Firebase account password", &mut self.password);
            if ui.button("Sign in with email").clicked() {
                let email = self.cloud_email.trim().to_owned();
                let password = std::mem::take(&mut self.password);
                self.cloud_task(ui.ctx(), move || {
                    cloud::Session::sign_in(&email, &password)
                        .map(|account| CloudResult::Account(Arc::new(account)))
                        .map_err(|error| error.to_string())
                });
            }
            ui.separator();
            if self.cloud_job.is_none() {
                ui.label("Google sign-in uses your system browser.");
                if !cloud::uses_bundled_google_configuration() {
                    field(ui, "Google Desktop OAuth JSON file", &mut self.cloud_oauth);
                    #[cfg(windows)]
                    if ui.button("Choose Google OAuth client file…").clicked()
                        && let Some(path) = rfd::FileDialog::new()
                            .add_filter("Google OAuth client", &["json"])
                            .pick_file()
                    {
                        self.cloud_oauth = path.to_string_lossy().into_owned();
                    }
                }
                if ui.button("Continue with Google").clicked() {
                    self.start_google(ui.ctx());
                }
            }
        }
        if self.cloud_job.is_none() && ui.button("Back").clicked() {
            self.show(Screen::Welcome);
        }
    }

    fn backup_after_change(&mut self) {
        if let Some(vault) = &self.session
            && let Err(error) = vault.update_backup()
        {
            self.status = format!("Vault saved. Automatic backup failed: {error}");
        }
    }

    fn automatic_backup_settings(&mut self, ui: &mut egui::Ui) {
        let Some(vault) = &self.session else { return };
        ui.heading("Automatic encrypted backups");
        if let Ok(Some(folder)) = vault.backup_directory() {
            ui.label(format!("Folder: {}", folder.display()));
            if ui.button("Back up now").clicked() {
                self.status = match vault.update_backup() {
                    Ok(_) => "Encrypted backup saved.".into(),
                    Err(error) => error.to_string(),
                };
            }
            if ui.button("Stop automatic backups").clicked() {
                self.status = match vault.stop_backups() {
                    Ok(()) => "Automatic backups stopped. Existing files were kept.".into(),
                    Err(error) => error.to_string(),
                };
            }
        } else {
            ui.horizontal(|ui| {
                ui.text_edit_singleline(&mut self.backup_path);
                #[cfg(windows)]
                if ui.button("Choose folder…").clicked()
                    && let Some(folder) = rfd::FileDialog::new().pick_folder()
                {
                    self.backup_path = folder.to_string_lossy().into_owned();
                }
            });
            if ui.button("Enable automatic backups").clicked() {
                self.status = match vault.configure_backups(&PathBuf::from(self.backup_path.trim()))
                {
                    Ok(()) => "First encrypted backup saved.".into(),
                    Err(error) => error.to_string(),
                };
            }
        }
    }

    #[cfg(windows)]
    fn refresh_hello(&mut self) {
        self.hello_credential = self
            .directory
            .as_deref()
            .and_then(|directory| DesktopVault::device_credential(directory).ok().flatten());
    }

    #[cfg(windows)]
    fn windows_hello_settings(&mut self, ui: &mut egui::Ui) {
        let Some(vault) = &self.session else { return };
        ui.heading("Windows Hello");
        ui.label("Use your Windows Hello fingerprint, face, or device PIN when the platform authenticator supports PRF.");
        let configured = self.hello_credential.is_some();
        if configured {
            if ui.button("Remove Windows Hello unlock").clicked() {
                self.status = match vault.remove_device_unlock() {
                    Ok(()) => {
                        self.hello_credential = None;
                        "Windows Hello unlock removed.".into()
                    }
                    Err(error) => error.to_string(),
                };
            }
        } else if windows_hello::available() {
            if ui.button("Set up Windows Hello").clicked() {
                let result = (|| {
                    Vault::unlock(self.password.as_bytes(), vault.vault().header().clone())?;
                    let (credential, salt) = windows_hello::enrollment()?;
                    let secret = windows_hello::assertion(&credential, salt)?;
                    vault.configure_device_unlock(
                        self.password.as_bytes(),
                        credential,
                        salt,
                        &secret[..],
                    )
                })();
                self.clear_credentials();
                self.refresh_hello();
                self.status = match result {
                    Ok(()) => "Windows Hello unlock enabled on this device.".into(),
                    Err(error) => error.to_string(),
                };
            }
        } else {
            ui.label("Windows Hello PRF is unavailable. Use the master password.");
        }
        ui.separator();
    }

    fn settings(&mut self, ui: &mut egui::Ui) {
        ui.heading("Security");
        ui.label("The vault auto-locks after five minutes of inactivity.");
        password_field(ui, "Current master password", &mut self.password);
        #[cfg(windows)]
        self.windows_hello_settings(ui);
        let configured = self
            .session
            .as_ref()
            .is_some_and(DesktopVault::has_recovery);
        if ui
            .button(if configured {
                "Replace recovery key"
            } else {
                "Create recovery key"
            })
            .clicked()
            && let Some(vault) = self.session.as_mut()
        {
            let result = vault.issue_recovery_key(self.password.as_bytes());
            self.clear_credentials();
            match result {
                Ok(code) => {
                    self.shown_recovery = Some(code);
                    self.backup_after_change();
                }
                Err(error) => self.status = error.to_string(),
            }
        }
        if configured {
            ui.label("Backup files exported before the reset can still be opened with the old code. Delete old backups you no longer need and export a new one.");
        }
        if let Some(code) = self.shown_recovery.clone() {
            ui.label("Write this key down and keep it separate from the backup. It is shown once.");
            ui.monospace(code.as_str());
            let just_copied = self.clipboard.as_ref().is_some_and(|(since, copied)| {
                since.elapsed() < COPIED && copied.as_str() == code.as_str()
            });
            if ui
                .button(if just_copied { "Copied" } else { "Copy code" })
                .clicked()
            {
                self.copy(
                    &code,
                    "Recovery code copied for 15 seconds. Save it somewhere safe now.",
                );
            }
            if ui.button("I saved my recovery key").clicked() {
                self.shown_recovery = None;
            }
        }
        ui.separator();
        password_field(ui, "New master password", &mut self.next);
        password_field(ui, "Confirm new password", &mut self.confirmation);
        if ui.button("Change master password").clicked() {
            if *self.next != *self.confirmation {
                self.status = "The passwords do not match.".into();
            } else if let Some(vault) = self.session.as_mut() {
                let result = vault.change_password(self.password.as_bytes(), self.next.as_bytes());
                self.clear_credentials();
                match result {
                    Ok(()) => {
                        self.status = "Master password changed.".into();
                        #[cfg(windows)]
                        self.refresh_hello();
                        self.backup_after_change();
                    }
                    Err(error) => self.status = error.to_string(),
                }
            }
        }
        ui.separator();
        self.automatic_backup_settings(ui);
        ui.separator();
        self.file_field(ui, true);
        if ui.button("Export encrypted backup").clicked()
            && let Some(vault) = &self.session
        {
            self.status = match vault.export(&PathBuf::from(self.path.trim())) {
                Ok(()) => "Encrypted backup saved.".into(),
                Err(error) => error.to_string(),
            };
        }
        ui.separator();
        ui.checkbox(
            &mut self.delete_confirm,
            "Permanently delete the vault on this device",
        );
        if ui
            .add_enabled(self.delete_confirm, egui::Button::new("Delete vault"))
            .clicked()
            && let Some(vault) = &self.session
        {
            match vault.delete(self.password.as_bytes()) {
                Ok(()) => self.lock(),
                Err(error) => {
                    self.clear_credentials();
                    self.status = error.to_string();
                }
            }
        }
        if ui.button("Back to settings").clicked() {
            self.show(Screen::Settings);
        }
    }
}

fn field(ui: &mut egui::Ui, label: &str, value: &mut String) {
    ui.label(label);
    show_sensitive(ui, TextEdit::singleline(value));
}

fn password_field(ui: &mut egui::Ui, label: &str, value: &mut String) {
    ui.label(label);
    show_sensitive(ui, TextEdit::singleline(value).password(true));
}

fn show_sensitive(ui: &mut egui::Ui, edit: TextEdit<'_>) {
    let mut output = edit.show(ui);
    output.state.clear_undoer();
    output.state.store(ui.ctx(), output.response.id);
}

fn copy_secret(clipboard: &mut arboard::Clipboard, secret: &str) -> Result<(), arboard::Error> {
    #[cfg(windows)]
    {
        use arboard::SetExtWindows;
        clipboard.set().exclude_from_monitoring().text(secret)
    }
    #[cfg(not(windows))]
    clipboard.set_text(secret)
}

impl eframe::App for Hirz {
    fn persist_egui_memory(&self) -> bool {
        false
    }

    fn update(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        self.finish_cloud_task();
        #[cfg(windows)]
        if let Some(result) = self.update_job.as_ref().and_then(|job| job.try_recv().ok()) {
            self.update_job = None;
            match result {
                Ok(update) => self.update = update,
                Err(_) if self.session.is_none() => {
                    self.status = "Could not verify available updates.".into()
                }
                Err(_) => {}
            }
        }
        self.theme.apply(ctx);
        if self
            .clipboard
            .as_ref()
            .is_some_and(|(since, _)| since.elapsed() >= COPY)
        {
            self.clear_clipboard();
        }
        if self.session.is_some() && self.last_activity.elapsed() >= IDLE {
            self.lock();
        }
        if ctx.input(|input| !input.events.is_empty()) {
            self.last_activity = Instant::now();
        }
        if self.session.is_some() || self.clipboard.is_some() {
            ctx.request_repaint_after(Duration::from_secs(1));
        }
        let wide = ctx.input(|input| input.screen_rect().width() >= 720.0);
        if self.session.is_some() && wide {
            egui::SidePanel::left("hirz-navigation")
                .exact_width(164.0)
                .show(ctx, |ui| {
                    ui.add_space(18.0);
                    menu::section_title(ui, "HirzPass");
                    self.nav(ui, false);
                });
        }
        if self.session.is_some() && !wide {
            egui::TopBottomPanel::bottom("hirz-navigation").show(ctx, |ui| self.nav(ui, true));
        }
        egui::CentralPanel::default().show(ctx, |ui| {
            ui.add_space(10.0);
            ui.heading(
                RichText::new("HirzPass")
                    .size(32.0)
                    .color(Color32::from_rgb(182, 169, 253)),
            );
            if !self.status.is_empty() {
                ui.label(&self.status);
            }
            ui.separator();
            match self.screen {
                Screen::Welcome => self.welcome(ui),
                Screen::Unlock => self.unlock_view(ui),
                Screen::Import => self.recovery_view(ui, true),
                Screen::Recover => self.recovery_view(ui, false),
                Screen::Settings => {
                    egui::ScrollArea::vertical().show(ui, |ui| self.settings_hub(ui));
                }
                Screen::Security => {
                    egui::ScrollArea::vertical().show(ui, |ui| self.settings(ui));
                }
                Screen::Browse => self.browse(ui),
                Screen::Tools => self.tools_view(ui),
                Screen::Profile => self.profile_view(ui),
                Screen::ImportItems => self.import_items_view(ui),
                Screen::Vault => self.vault_view(ui),
                Screen::Cloud => {
                    egui::ScrollArea::vertical().show(ui, |ui| self.cloud_view(ui));
                }
            }
        });
        self.editor(ctx);
    }
}

impl Drop for Hirz {
    fn drop(&mut self) {
        self.clear_clipboard();
    }
}
