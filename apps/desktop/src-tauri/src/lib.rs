use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;
use uuid::Uuid;

const OPENROUTER_CREDENTIAL_TARGET: &str = "TaxFlow.AI.OpenRouter";

fn validate_openrouter_key(api_key: &str) -> Result<(), String> {
    let api_key = api_key.trim();
    if !api_key.starts_with("sk-or-v1-")
        || api_key.len() <= "sk-or-v1-".len()
        || api_key.len() > 1024
    {
        return Err("Enter a valid OpenRouter API key beginning with sk-or-v1-.".into());
    }
    Ok(())
}

#[cfg(windows)]
mod windows_credentials {
    use super::OPENROUTER_CREDENTIAL_TARGET;
    use std::ptr::null_mut;
    use std::slice;
    use windows_sys::Win32::Foundation::{ERROR_NOT_FOUND, GetLastError};
    use windows_sys::Win32::Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree,
        CredReadW, CredWriteW,
    };

    fn target_name() -> Vec<u16> {
        OPENROUTER_CREDENTIAL_TARGET
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn save(api_key: &str) -> Result<(), String> {
        let mut target = target_name();
        let mut username = "OpenRouter\0".encode_utf16().collect::<Vec<_>>();
        let mut secret = api_key.as_bytes().to_vec();
        let mut credential: CREDENTIALW = unsafe { std::mem::zeroed() };
        credential.Type = CRED_TYPE_GENERIC;
        credential.TargetName = target.as_mut_ptr();
        credential.CredentialBlobSize = secret.len() as u32;
        credential.CredentialBlob = secret.as_mut_ptr();
        credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
        credential.UserName = username.as_mut_ptr();

        let saved = unsafe { CredWriteW(&credential, 0) } != 0;
        secret.fill(0);
        if !saved {
            return Err(format!(
                "Windows Credential Manager could not save the OpenRouter key: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    pub fn read() -> Result<Option<String>, String> {
        let target = target_name();
        let mut credential = null_mut();
        if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) } == 0 {
            if unsafe { GetLastError() } == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(format!(
                "Windows Credential Manager could not read the OpenRouter key: {}",
                std::io::Error::last_os_error()
            ));
        }

        let decoded = unsafe {
            let credential = &*credential;
            if credential.CredentialBlob.is_null() || credential.CredentialBlobSize == 0 {
                Err("The saved OpenRouter key is empty.".to_string())
            } else {
                let bytes = slice::from_raw_parts(
                    credential.CredentialBlob,
                    credential.CredentialBlobSize as usize,
                );
                std::str::from_utf8(bytes)
                    .map(str::to_owned)
                    .map_err(|_| "The saved OpenRouter key is invalid.".to_string())
            }
        };
        unsafe { CredFree(credential.cast()) };
        decoded.map(Some)
    }

    pub fn delete() -> Result<(), String> {
        let target = target_name();
        if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0
            && unsafe { GetLastError() } != ERROR_NOT_FOUND
        {
            return Err(format!(
                "Windows Credential Manager could not remove the OpenRouter key: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }
}

#[tauri::command]
fn save_openrouter_api_key(api_key: String) -> Result<(), String> {
    validate_openrouter_key(&api_key)?;
    #[cfg(windows)]
    return windows_credentials::save(api_key.trim());
    #[cfg(not(windows))]
    Err("Secure OpenRouter key storage is available only in the Windows desktop app.".into())
}

#[tauri::command]
fn get_openrouter_api_key() -> Result<Option<String>, String> {
    #[cfg(windows)]
    return windows_credentials::read();
    #[cfg(not(windows))]
    Err("Secure OpenRouter key storage is available only in the Windows desktop app.".into())
}

#[tauri::command]
fn has_openrouter_api_key() -> Result<bool, String> {
    get_openrouter_api_key().map(|api_key| api_key.is_some())
}

#[tauri::command]
fn delete_openrouter_api_key() -> Result<(), String> {
    #[cfg(windows)]
    return windows_credentials::delete();
    #[cfg(not(windows))]
    Err("Secure OpenRouter key storage is available only in the Windows desktop app.".into())
}

#[tauri::command]
fn open_file_with_default_app(
    app: tauri::AppHandle,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    const MAX_OPEN_FILE_BYTES: usize = 100 * 1024 * 1024;
    if bytes.is_empty() {
        return Err("The file is empty and cannot be opened.".into());
    }
    if bytes.len() > MAX_OPEN_FILE_BYTES {
        return Err("Files larger than 100 MB cannot be opened through TaxFlow.".into());
    }

    let cache_root = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Could not resolve the temporary document folder: {error}"))?;
    let open_dir = cache_root.join("opened-documents");
    fs::create_dir_all(&open_dir)
        .map_err(|error| format!("Could not prepare the temporary document folder: {error}"))?;
    let canonical_open_dir = fs::canonicalize(&open_dir)
        .map_err(|error| format!("Could not verify the temporary document folder: {error}"))?;
    let safe_name = safe_file_name(&file_name)?;
    ensure_allowed_open_extension(&safe_name)?;
    let destination = canonical_open_dir.join(format!("{}-{safe_name}", Uuid::new_v4()));

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&destination)
        .map_err(|error| format!("Could not prepare this file for the default app: {error}"))?;
    if let Err(error) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
        drop(file);
        if let Err(cleanup_error) = fs::remove_file(&destination) {
            log::warn!("Could not remove an incomplete temporary open file: {cleanup_error}");
        }
        return Err(format!("Could not save a temporary copy of this file: {error}"));
    }
    drop(file);

    if let Err(error) = open::that_detached(&destination) {
        if let Err(cleanup_error) = fs::remove_file(&destination) {
            log::warn!("Could not remove a temporary file after the default app failed: {cleanup_error}");
        }
        return Err(format!("No default application could open this file: {error}"));
    }

    let cleanup_path = destination.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(15 * 60));
        for _ in 0..10 {
            if fs::remove_file(&cleanup_path).is_ok() || !cleanup_path.exists() {
                return;
            }
            std::thread::sleep(Duration::from_secs(30));
        }
    });

    Ok(())
}

fn safe_file_name(value: &str) -> Result<String, String> {
    let name = value
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | ' ')
        })
        .take(200)
        .collect::<String>();
    let path = Path::new(&name);
    if name.is_empty()
        || name == "."
        || name == ".."
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err("The remote document filename is not safe to save.".into());
    }
    Ok(name)
}

fn ensure_allowed_open_extension(file_name: &str) -> Result<(), String> {
    const ALLOWED: &[&str] = &["pdf", "png", "jpg", "jpeg", "webp", "csv", "xlsx", "xls", "doc", "docx", "txt"];
    let extension = Path::new(file_name)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .ok_or_else(|| "This file type cannot be opened from Orvexa.".to_string())?;
    if ALLOWED.contains(&extension.as_str()) {
        Ok(())
    } else {
        Err("This file type cannot be opened from Orvexa.".into())
    }
}

#[cfg(any(windows, test))]
fn resolve_webview_data_dir(base_local_data_dir: &Path, is_debug: bool) -> PathBuf {
    if is_debug {
        base_local_data_dir.join("dev-webview")
    } else {
        base_local_data_dir.to_path_buf()
    }
}

#[cfg(any(windows, test))]
fn is_recoverable_webview2_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("0x800700aa")
        || lower.contains("requested resource is in use")
        || lower.contains("failed to create webview")
        || lower.contains("webview2 error")
}

#[cfg(windows)]
fn is_recoverable_webview2_error(error: &tauri::Error) -> bool {
    is_recoverable_webview2_message(&error.to_string())
}

#[cfg(any(windows, test))]
fn cleanup_stale_broken_ebwebview_dirs(data_dir: &Path) {
    let Ok(entries) = fs::read_dir(data_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if name.starts_with("EBWebView.broken-") && path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// Quarantines a broken or incompatible `EBWebView` profile directory so
/// WebView2 can reinitialize cleanly without touching `logs/` or other app data.
#[cfg(any(windows, test))]
fn quarantine_broken_ebwebview(data_dir: &Path) -> Option<PathBuf> {
    cleanup_stale_broken_ebwebview_dirs(data_dir);
    let ebwebview = data_dir.join("EBWebView");
    if !ebwebview.exists() {
        return None;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let quarantined = data_dir.join(format!("EBWebView.broken-{stamp}"));
    if fs::rename(&ebwebview, &quarantined).is_ok() {
        return Some(quarantined);
    }
    if fs::remove_dir_all(&ebwebview).is_ok() {
        return Some(ebwebview);
    }
    None
}

#[cfg(windows)]
fn sweep_stale_recovery_webview_dirs(recovery_root: &Path, max_age: Duration) {
    let Ok(entries) = fs::read_dir(recovery_root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let should_remove = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .map(|age| age >= max_age)
            .unwrap_or(true);
        if should_remove {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

#[cfg(windows)]
fn build_main_window(
    app: &tauri::AppHandle,
    config: &tauri::utils::config::WindowConfig,
    data_dir: Option<&Path>,
) -> tauri::Result<tauri::WebviewWindow> {
    let mut builder = tauri::WebviewWindowBuilder::from_config(app, config)?;
    if let Some(dir) = data_dir {
        fs::create_dir_all(dir)?;
        builder = builder.data_directory(dir.to_path_buf());
    }
    builder.build()
}

#[cfg(any(windows, test))]
fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".orvexa-write-probe-{}", Uuid::new_v4()));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(any(windows, test))]
fn select_writable_webview_dir(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|dir| is_dir_writable(dir)).cloned()
}

#[cfg(windows)]
fn resolve_primary_webview_dir(app: &tauri::AppHandle) -> PathBuf {
    let mut candidates = Vec::new();
    if let Ok(local_dir) = app.path().app_local_data_dir() {
        candidates.push(resolve_webview_data_dir(&local_dir, cfg!(debug_assertions)));
    }
    if let Ok(cache_dir) = app.path().app_cache_dir() {
        candidates.push(cache_dir.join(if cfg!(debug_assertions) {
            "dev-webview"
        } else {
            "webview"
        }));
    }
    candidates.push(std::env::temp_dir().join(if cfg!(debug_assertions) {
        "orvexa-ai-dev-webview"
    } else {
        "orvexa-ai-webview"
    }));
    #[cfg(debug_assertions)]
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("dev-webview"),
    );

    select_writable_webview_dir(&candidates).unwrap_or_else(|| {
        std::env::temp_dir().join(format!("orvexa-ai-webview-{}", Uuid::new_v4()))
    })
}

#[cfg(windows)]
fn resolve_recovery_root(app: &tauri::AppHandle) -> PathBuf {
    let mut candidates = Vec::new();
    if let Ok(cache_dir) = app.path().app_cache_dir() {
        candidates.push(cache_dir.join("webview-recovery"));
    }
    candidates.push(std::env::temp_dir().join("orvexa-ai-webview-recovery"));
    #[cfg(debug_assertions)]
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("webview-recovery"),
    );
    select_writable_webview_dir(&candidates)
        .unwrap_or_else(|| std::env::temp_dir().join("orvexa-ai-webview-recovery"))
}

/// Creates the main window with automatic recovery for transient WebView2 busy
/// locks (`HRESULT 0x800700AA`), unwritable data directories, and incompatible
/// `EBWebView` profiles.
fn create_main_window_resilient(app: &tauri::AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let window_config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .or_else(|| app.config().app.windows.first())
        .cloned()
        .expect("main window config is missing");

    #[cfg(not(windows))]
    {
        tauri::WebviewWindowBuilder::from_config(app, &window_config)?.build()
    }

    #[cfg(windows)]
    {
        if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_some() {
            return build_main_window(app, &window_config, None);
        }

        let primary_dir = resolve_primary_webview_dir(app);

        match build_main_window(app, &window_config, Some(&primary_dir)) {
            Ok(window) => return Ok(window),
            Err(err) if is_recoverable_webview2_error(&err) => {
                log::warn!(
                    "WebView2 startup failed in {} ({err}); retrying after brief backoff.",
                    primary_dir.display()
                );
            }
            Err(err) => return Err(err),
        }

        std::thread::sleep(Duration::from_millis(250));
        match build_main_window(app, &window_config, Some(&primary_dir)) {
            Ok(window) => return Ok(window),
            Err(err) if is_recoverable_webview2_error(&err) => {
                log::warn!(
                    "WebView2 retry failed in {} ({err}); quarantining EBWebView and retrying.",
                    primary_dir.display()
                );
            }
            Err(err) => return Err(err),
        }

        let _ = quarantine_broken_ebwebview(&primary_dir);
        match build_main_window(app, &window_config, Some(&primary_dir)) {
            Ok(window) => return Ok(window),
            Err(err) if is_recoverable_webview2_error(&err) => {
                log::warn!(
                    "WebView2 still failed after quarantine ({err}); falling back to recovery data directory."
                );
            }
            Err(err) => return Err(err),
        }

        let recovery_root = resolve_recovery_root(app);
        if recovery_root.exists() {
            sweep_stale_recovery_webview_dirs(&recovery_root, Duration::from_secs(60 * 60));
        }
        let recovery_dir = recovery_root.join(Uuid::new_v4().to_string());
        build_main_window(app, &window_config, Some(&recovery_dir))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_allowed_open_extension, is_recoverable_webview2_message,
        quarantine_broken_ebwebview, resolve_webview_data_dir, safe_file_name,
        select_writable_webview_dir, validate_openrouter_key,
    };
    use std::fs;
    use std::path::Path;
    use uuid::Uuid;

    #[test]
    fn unsafe_document_names_cannot_become_path_components() {
        assert!(safe_file_name("").is_err());
        assert!(safe_file_name("..").is_err());
        assert_eq!(safe_file_name("../invoice.pdf").unwrap(), "..invoice.pdf");
    }

    #[test]
    fn openrouter_key_validation_rejects_empty_or_unrecognized_keys() {
        assert!(validate_openrouter_key("sk-or-v1-test-key").is_ok());
        assert!(validate_openrouter_key("").is_err());
        assert!(validate_openrouter_key("not-an-openrouter-key").is_err());
        assert!(validate_openrouter_key(&format!("sk-or-v1-{}", "x".repeat(1024))).is_err());
    }

    #[test]
    fn open_file_allowlist_rejects_executable_extensions() {
        assert!(ensure_allowed_open_extension("invoice.pdf").is_ok());
        assert!(ensure_allowed_open_extension("statement.XLSX").is_ok());
        assert!(ensure_allowed_open_extension("payload.exe").is_err());
        assert!(ensure_allowed_open_extension("script.cmd").is_err());
        assert!(ensure_allowed_open_extension("document").is_err());
    }

    #[test]
    fn dev_and_release_webview_data_dirs_are_isolated() {
        let base = Path::new("C:\\Users\\test\\AppData\\Local\\com.taxflow.ai");
        assert_eq!(resolve_webview_data_dir(base, true), base.join("dev-webview"));
        assert_eq!(resolve_webview_data_dir(base, false), base);
    }

    #[test]
    fn detects_recoverable_webview2_busy_and_creation_errors() {
        assert!(is_recoverable_webview2_message(
            "runtime error: failed to create webview: WebView2 error: WindowsError(Error { code: HRESULT(0x800700AA), message: \"The requested resource is in use.\" })"
        ));
        assert!(is_recoverable_webview2_message("WebView2 error: busy"));
        assert!(!is_recoverable_webview2_message("Access is denied. (0x80070005)"));
    }

    #[test]
    fn quarantine_broken_ebwebview_moves_profile_and_preserves_siblings() {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("test-wv2-unit-{}", Uuid::new_v4()));
        let ebwebview = root.join("EBWebView");
        let logs = root.join("logs");
        fs::create_dir_all(&ebwebview).unwrap();
        fs::create_dir_all(&logs).unwrap();
        fs::write(ebwebview.join("Last Version"), b"158.0.4370.61").unwrap();
        fs::write(logs.join("orvexa-ai.log"), b"keep").unwrap();

        let moved = quarantine_broken_ebwebview(&root);
        assert!(moved.is_some());
        assert!(!ebwebview.exists());
        assert!(logs.join("orvexa-ai.log").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn select_writable_webview_dir_skips_unwritable_candidates() {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("test-wv2-select-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let file_as_dir = root.join("not-a-dir");
        fs::write(&file_as_dir, b"blocking-file").unwrap();
        let good_dir = root.join("writable");

        let chosen = select_writable_webview_dir(&[file_as_dir, good_dir.clone()]);
        assert_eq!(chosen, Some(good_dir));

        let _ = fs::remove_dir_all(&root);
    }
}

fn sweep_opened_documents_dir(open_dir: &std::path::Path, max_age: std::time::Duration) {
    let Ok(entries) = std::fs::read_dir(open_dir) else { return; };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() { continue; }
        let should_remove = if max_age.is_zero() {
            true
        } else {
            entry.metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .map(|age| age >= max_age)
                .unwrap_or(true)
        };
        if should_remove {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[tauri::command]
fn cleanup_opened_documents(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let open_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Could not resolve cache directory: {error}"))?
        .join("opened-documents");
    if open_dir.exists() {
        sweep_opened_documents_dir(&open_dir, std::time::Duration::ZERO);
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    #[cfg(desktop)]
    {
        use tauri::Manager;

        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
        }));
    }

    builder
        .invoke_handler(tauri::generate_handler![
            open_file_with_default_app,
            cleanup_opened_documents,
            save_openrouter_api_key,
            get_openrouter_api_key,
            has_openrouter_api_key,
            delete_openrouter_api_key
        ])
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if cfg!(debug_assertions) {
                if let Err(err) = app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                ) {
                    eprintln!("[Orvexa] Could not initialize debug log plugin: {err}");
                }
            }

            {
                use tauri::Manager;
                if let Ok(cache_dir) = app.path().app_cache_dir() {
                    let open_dir = cache_dir.join("opened-documents");
                    if open_dir.exists() {
                        std::thread::spawn(move || {
                            sweep_opened_documents_dir(&open_dir, std::time::Duration::from_secs(60 * 60));
                        });
                    }
                }
            }

            let main_window = create_main_window_resilient(app.handle()).map_err(|err| {
                eprintln!("[Orvexa] create_main_window_resilient failed: {err}");
                err
            })?;

            #[cfg(windows)]
            if let Err(err) = tauri::image::Image::from_app_icon_resource(128)
                .and_then(|icon| main_window.set_icon(icon))
            {
                log::warn!("Could not set main window icon: {err}");
            }

            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(err) = app.deep_link().register_all() {
                    log::warn!("Could not register deep-link schemes: {err}");
                }
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
