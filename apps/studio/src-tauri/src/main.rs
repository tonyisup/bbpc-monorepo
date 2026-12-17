#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod merge;

use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::Write,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

const PRODUCTION: &str = "https://record.badboyspodcast.com";
const DEV: &str = "http://localhost:3000";

fn origin() -> &'static str {
    if cfg!(debug_assertions) && std::env::var("BBPC_STUDIO_LOCAL").as_deref() == Ok("1") {
        DEV
    } else {
        PRODUCTION
    }
}

fn is_session(url: &Url, expected: &str) -> bool {
    url.origin().ascii_serialization() == expected
        && url.path().strip_prefix("/sessions/").is_some_and(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        })
}

fn session(window: &WebviewWindow) -> Result<String, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if !is_session(&url, origin()) {
        return Err("Not a studio session".into());
    }
    Ok(url.path().to_owned())
}

#[tauri::command]
async fn open_studio(window: WebviewWindow) -> Result<(), String> {
    window
        .navigate(origin().parse().unwrap())
        .map_err(|e| e.to_string())
}

#[derive(Default)]
struct Studio {
    busy: AtomicBool,
    merging: AtomicBool,
    confirming: AtomicBool,
    backups: Mutex<Backups>,
}

#[derive(Default)]
struct Backups {
    armed: Option<String>,
    files: HashMap<String, (File, u32)>,
}

#[tauri::command]
async fn studio_busy(
    window: WebviewWindow,
    state: tauri::State<'_, Studio>,
    busy: bool,
) -> Result<(), String> {
    session(&window)?;
    state.busy.store(busy, Ordering::Release);
    Ok(())
}

#[tauri::command]
async fn backup_arm(
    window: WebviewWindow,
    state: tauri::State<'_, Studio>,
    enabled: bool,
) -> Result<bool, String> {
    let page = session(&window)?;
    let approved = if enabled {
        let dialog = window.dialog().message("Save individual guest call tracks to Downloads/BBPC Studio while recording? These files stay on this computer until you delete them. Confirm everyone agrees before proceeding.")
            .title("Local call backups").buttons(MessageDialogButtons::OkCancel);
        tauri::async_runtime::spawn_blocking(move || dialog.blocking_show())
            .await
            .map_err(|e| e.to_string())?
    } else {
        false
    };
    if session(&window)? != page {
        return Err("Session changed".into());
    }
    let mut backups = state.backups.lock().unwrap();
    backups.armed = approved.then_some(page);
    backups.files.clear();
    Ok(approved)
}

fn label(text: &str) -> String {
    text.chars()
        .take(48)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn create(folder: &Path, name: &str, ext: &str) -> std::io::Result<File> {
    fs::create_dir_all(folder)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = folder.join(format!("BBPC-{stamp}-{}.{ext}", label(name)));
    let mut opts = File::options();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn folder(window: &WebviewWindow) -> Result<std::path::PathBuf, String> {
    window
        .path()
        .download_dir()
        .map(|p| p.join("BBPC Studio"))
        .map_err(|e| e.to_string())
}

impl Backups {
    fn append(
        &mut self,
        folder: &Path,
        key: String,
        ext: &str,
        seq: u32,
        bytes: &[u8],
    ) -> Result<(), String> {
        if key.len() > 160 || !matches!(ext, "webm" | "ogg" | "m4a") || bytes.len() > 1024 * 1024 {
            return Err("Invalid audio chunk".into());
        }
        if bytes.is_empty() {
            self.files.remove(&key);
            return Ok(());
        }
        if seq == 0 && !self.files.contains_key(&key) {
            if self.files.len() >= 24 {
                return Err("Too many tracks".into());
            }
            let file = create(folder, &key, ext).map_err(|e| e.to_string())?;
            self.files.insert(key.clone(), (file, 0));
        }
        let (file, next) = self.files.get_mut(&key).ok_or("Missing track")?;
        if seq != *next {
            return Err("Backup out of order".into());
        }
        file.write_all(bytes).map_err(|e| e.to_string())?;
        *next += 1;
        Ok(())
    }
}

#[tauri::command]
async fn backup_chunk(
    window: WebviewWindow,
    state: tauri::State<'_, Studio>,
    key: String,
    ext: String,
    seq: u32,
    data: String,
) -> Result<(), String> {
    let page = session(&window)?;
    let dir = folder(&window)?;
    let mut backups = state.backups.lock().unwrap();
    if backups.armed.as_ref() != Some(&page) || data.len() > 1_400_000 {
        return Err("Backup unavailable".into());
    }
    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    backups.append(&dir, key, &ext, seq, &bytes)
}

#[tauri::command]
async fn save_bundle(window: WebviewWindow, name: String, json: String) -> Result<(), String> {
    session(&window)?;
    if json.len() > 16 * 1024 * 1024 || !json.starts_with('{') {
        return Err("Invalid bundle".into());
    }
    let dir = folder(&window)?;
    let confirm = window
        .dialog()
        .message("Save the merge bundle with private recording links to Downloads/BBPC Studio?")
        .title("Export session")
        .buttons(MessageDialogButtons::OkCancel);
    if !tauri::async_runtime::spawn_blocking(move || confirm.blocking_show())
        .await
        .map_err(|e| e.to_string())?
    {
        return Err("Save cancelled".into());
    }
    create(&dir, &format!("merge-{name}"), "json")
        .and_then(|mut f| f.write_all(json.as_bytes()))
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn studio_merge_available(window: WebviewWindow) -> bool {
    session(&window).is_ok()
}

#[tauri::command]
async fn merge_session(
    window: WebviewWindow,
    state: tauri::State<'_, Studio>,
    json: String,
    progress: tauri::ipc::Channel<String>,
) -> Result<String, String> {
    let page = session(&window)?;
    if json.len() > 16 * 1024 * 1024 {
        return Err("Bundle too large".into());
    }
    let bundle: merge::Bundle = serde_json::from_str(&json).map_err(|_| "Invalid merge bundle")?;
    if page != format!("/sessions/{}", bundle.session_id) {
        return Err("Different session".into());
    }
    let inputs = bundle.inputs()?;
    let parent = folder(&window)?;
    if state.merging.swap(true, Ordering::AcqRel) {
        return Err("A merge is already running".into());
    }
    struct Reset<'a>(&'a AtomicBool);
    impl Drop for Reset<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release);
        }
    }
    let _reset = Reset(&state.merging);
    let confirm = window
        .dialog()
        .message(bundle.prompt(inputs.len()))
        .title("Download & merge")
        .buttons(MessageDialogButtons::OkCancel);
    let approved = tauri::async_runtime::spawn_blocking(move || confirm.blocking_show())
        .await
        .map_err(|e| e.to_string())?;
    if !approved {
        return Err("Merge cancelled".into());
    }
    if session(&window)? != page {
        return Err("Session changed".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        merge::run(&parent, bundle, inputs, json, |text| {
            let _ = progress.send(text);
        })
    })
    .await
    .map_err(|_| "Merge interrupted".to_owned())?
}

fn main() {
    let builder = tauri::Builder::default();
    // The standard macOS Quit item terminates the app directly. Route it
    // through CloseRequested so Command-Q also checks for unsaved audio.
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(|app| {
            use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
            let menu = Menu::default(app)?;
            let studio = Submenu::with_items(
                app,
                "BBPC Studio",
                true,
                &[
                    &PredefinedMenuItem::about(app, None, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(
                        app,
                        "quit-studio",
                        "Quit BBPC Studio",
                        true,
                        Some("Cmd+Q"),
                    )?,
                ],
            )?;
            menu.remove_at(0)?;
            menu.insert(&studio, 0)?;
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == "quit-studio" {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.close();
                }
            }
        });
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .manage(Studio::default())
        .invoke_handler(tauri::generate_handler![
            open_studio,
            studio_busy,
            backup_arm,
            backup_chunk,
            save_bundle,
            studio_merge_available,
            merge_session
        ])
        .setup(|app| {
            // IPC fetches carry an Origin without a path. Grant only the selected
            // service origin, then verify the top-level session URL in each command.
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("studio")
                    .window("main")
                    .local(false)
                    .remote(format!("{}/*", origin()))
                    .permission("allow-backup-arm")
                    .permission("allow-backup-chunk")
                    .permission("allow-studio-busy")
                    .permission("allow-save-bundle")
                    .permission("allow-studio-merge-available")
                    .permission("allow-merge-session"),
            )?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("BBPC Studio")
                .inner_size(1460., 920.)
                .min_inner_size(1024., 680.)
                .disable_drag_drop_handler()
                .center()
                .on_page_load(|window, page| {
                    if page.event() == tauri::webview::PageLoadEvent::Started {
                        let state = window.state::<Studio>();
                        state.busy.store(false, Ordering::Release);
                        *state.backups.lock().unwrap() = Backups::default();
                    }
                })
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<Studio>();
                if !state.busy.load(Ordering::Acquire) && !state.merging.load(Ordering::Acquire) { return; }
                api.prevent_close();
                if state.confirming.swap(true, Ordering::AcqRel) { return; }
                let handle = window.clone();
                window.dialog()
                    .message("Recording, saving or merging is in progress. Closing now can lose audio. Close anyway?")
                    .title("Close BBPC Studio?")
                    .buttons(MessageDialogButtons::OkCancel)
                    .show(move |yes| {
                        handle.state::<Studio>().confirming.store(false, Ordering::Release);
                        if yes { let _ = handle.destroy(); }
                    });
            }
        });
    builder
        .run(tauri::generate_context!())
        .expect("Could not start BBPC Studio");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_exact_recording_sessions() {
        for host in [
            "https://record.badboyspodcast.com.evil.test",
            "http://record.badboyspodcast.com",
            DEV,
            "https://record.badboyspodcast.com:8443",
        ] {
            assert!(!is_session(
                &format!("{host}/sessions/a").parse().unwrap(),
                PRODUCTION
            ));
        }
        for path in ["/", "/sessions/", "/sessions/a/b", "/sessions/%2e%2f"] {
            assert!(!is_session(
                &format!("{PRODUCTION}{path}").parse().unwrap(),
                PRODUCTION
            ));
        }
        assert!(is_session(
            &format!("{PRODUCTION}/sessions/sess_A-b").parse().unwrap(),
            PRODUCTION
        ));
    }
    #[test]
    fn chunks_are_ordered_confined_and_never_overwritten() {
        let path = std::env::temp_dir().join(format!("bbpc-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        let mut b = Backups::default();
        let key = "../a/b";
        assert!(b.append(&path, key.into(), "exe", 0, b"a").is_err());
        b.append(&path, key.into(), "webm", 0, b"a").unwrap();
        assert!(b.append(&path, key.into(), "webm", 0, b"a").is_err());
        assert!(b.append(&path, key.into(), "webm", 2, b"c").is_err());
        b.append(&path, key.into(), "webm", 1, b"b").unwrap();
        b.append(&path, key.into(), "webm", 2, &[]).unwrap();
        assert!(b.files.is_empty());
        let file = fs::read_dir(&path).unwrap().next().unwrap().unwrap().path();
        assert_eq!(fs::read(file).unwrap(), b"ab");
        fs::remove_dir_all(path).unwrap();
    }
}
