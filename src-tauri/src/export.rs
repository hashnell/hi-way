//! Backup files (JSON).
//!
//! * "basic":    the app's settings (theme, fonts, behaviour…). Nothing secret, stored as is.
//! * "advanced": the settings plus the whole vault — sessions with their saved passwords,
//!   folders, bookmarks, snippets, notes, quick-connect history. The vault part is encrypted under
//!   an export password (Argon2id + XChaCha20-Poly1305, see vault::seal_for_export); only counts of
//!   what it holds are readable without it. Images in notes are added as they are on disk: each
//!   encrypted under a key of its own, which is in the vault part.
//!
//! The save / open dialogs are shown from here, not from the page: the webview never names the
//! file a backup (credentials included) is written to or read from, so script running in it
//! cannot point an export at a place of its choosing.
//!
//! Importing an advanced backup takes three steps, tied together by a token:
//! `import_pick` (choose the file, read its header) → `import_unlock` (export password → a
//! preview of what merge / replace would do) → `import_apply`. `import_cancel` forgets it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, FilePath};
use zeroize::Zeroizing;

use crate::{notes, vault};

const FORMAT: &str = "hi-way-export";
const VERSION: u32 = 1;
/// "2026-12-01T10:20:30.456+01:00" and the like; anything much longer is not a timestamp.
const MAX_EXPORTED_AT: usize = 40;

fn header(app: &AppHandle, kind: &str, exported_at: &str) -> serde_json::Map<String, Value> {
    let mut m = serde_json::Map::new();
    m.insert("format".into(), json!(FORMAT));
    m.insert("version".into(), json!(VERSION));
    m.insert("type".into(), json!(kind));
    m.insert("exportedAt".into(), json!(exported_at));
    m.insert("app".into(), json!({ "name": "Hi-Way", "version": app.package_info().version.to_string() }));
    m
}

fn check_exported_at(exported_at: &str) -> Result<(), String> {
    if exported_at.len() > MAX_EXPORTED_AT || exported_at.chars().any(|c| c.is_control()) {
        return Err("invalid export time".into());
    }
    Ok(())
}

/// `hi-way-<what>-YYYY-MM-DD.json`, the date taken from `exported_at` when it starts with one.
fn default_file_name(what: &str, exported_at: &str) -> String {
    let day = exported_at.get(..10).filter(|d| {
        let b = d.as_bytes();
        b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
    });
    match day {
        Some(day) => format!("hi-way-{what}-{day}.json"),
        None => format!("hi-way-{what}.json"),
    }
}

fn into_path(p: FilePath) -> Result<PathBuf, String> {
    p.into_path().map_err(|e| format!("cannot use the chosen file: {e}"))
}

/// Shows the save dialog over `window`. None = cancelled.
async fn ask_save_path(window: &WebviewWindow, title: &str, file_name: String) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .set_file_name(file_name)
        .add_filter("JSON", &["json"])
        .save_file(move |p| {
            let _ = tx.send(p);
        });
    rx.await.map_err(|_| "the file dialog closed unexpectedly".to_string())?.map(into_path).transpose()
}

/// Shows the open dialog over `window`. None = cancelled.
async fn ask_open_path(window: &WebviewWindow, title: &str) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .add_filter("JSON", &["json"])
        .pick_file(move |p| {
            let _ = tx.send(p);
        });
    rx.await.map_err(|_| "the file dialog closed unexpectedly".to_string())?.map(into_path).transpose()
}

/// A backup is never written into Hi-Way's own folder: it would sit next to (or over) vault.dat.
fn check_target(path: &Path) -> Result<(), String> {
    let name = path.file_name().ok_or("no file chosen")?;
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).ok_or("no folder chosen")?;
    let dir = std::fs::canonicalize(dir).map_err(|e| format!("cannot use the folder {}: {e}", dir.display()))?;
    let app_dir = crate::store::app_dir()?;
    let app_dir = std::fs::canonicalize(&app_dir).unwrap_or(app_dir);
    if dir.starts_with(&app_dir) {
        return Err(format!("Choose a folder outside {} (Hi-Way keeps its own files there)", app_dir.display()));
    }
    if std::fs::symlink_metadata(dir.join(name)).is_ok_and(|m| m.is_dir()) {
        return Err(format!("{} is a folder", path.display()));
    }
    Ok(())
}

/// Writes next to the target first, then renames: an interrupted export never leaves half a file.
fn write_json(path: &Path, doc: &Value) -> Result<(), String> {
    check_target(path)?;
    let name = path.file_name().ok_or("no file chosen")?.to_string_lossy().into_owned();
    // a new file of our own (create_new): never an existing file or a link someone placed there
    let tmp = path.with_file_name(format!("{name}.{}.tmp", &uuid::Uuid::new_v4().simple().to_string()[..8]));
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        let mut f = std::io::BufWriter::new(std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?);
        serde_json::to_writer_pretty(&mut f, doc)?;
        f.write_all(b"\n")?;
        f.into_inner()?.sync_all()
    };
    if let Err(e) = write() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot write {}: {e}", path.display()));
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("cannot write {}: {e}", path.display())
    })
}

fn check_settings(settings: &Value) -> Result<(), String> {
    if settings.is_object() { Ok(()) } else { Err("settings must be an object".into()) }
}

/// Basic export: settings only. Asks where to save; returns the file written, None = cancelled.
#[tauri::command]
pub async fn export_basic(app: AppHandle, window: WebviewWindow, settings: Value, exported_at: String) -> Result<Option<String>, String> {
    check_settings(&settings)?;
    check_exported_at(&exported_at)?;
    let Some(path) = ask_save_path(&window, "Export settings", default_file_name("settings", &exported_at)).await? else {
        return Ok(None);
    };
    let mut doc = header(&app, "basic", &exported_at);
    doc.insert("settings".into(), settings);
    write_json(&path, &Value::Object(doc))?;
    Ok(Some(path.display().to_string()))
}

/// Advanced export: settings + the vault, sealed under `password`. `current` = the master
/// password, required when one is set; it is checked before the save dialog is shown.
/// Returns the file written, None = cancelled.
#[tauri::command]
pub async fn export_advanced(
    app: AppHandle,
    window: WebviewWindow,
    settings: Value,
    exported_at: String,
    password: String,
    current: Option<String>,
) -> Result<Option<String>, String> {
    check_settings(&settings)?;
    check_exported_at(&exported_at)?;
    let (sealed, summary, images) = vault::seal_for_export(Zeroizing::new(password), current.map(Zeroizing::new)).await?;
    let Some(path) = ask_save_path(&window, "Export all data", default_file_name("backup", &exported_at)).await? else {
        return Ok(None);
    };
    let mut doc = header(&app, "advanced", &exported_at);
    doc.insert("settings".into(), settings);
    doc.insert("contains".into(), serde_json::to_value(summary).map_err(|e| e.to_string())?);
    doc.insert("vault".into(), serde_json::to_value(sealed).map_err(|e| e.to_string())?);
    if !images.is_empty() {
        doc.insert("images".into(), Value::Object(images));
    }
    write_json(&path, &Value::Object(doc))?;
    Ok(Some(path.display().to_string()))
}

// ───────────────────────── import ─────────────────────────

/// Far larger than any real backup; keeps a wrongly picked file from being read into memory.
/// Images come on top (in base64): whatever was exported can be imported again.
const MAX_IMPORT_BYTES: u64 = 64 * 1024 * 1024 + notes::MAX_TOTAL / 3 * 4;
/// Imports in progress (one per open import dialog); the oldest is dropped beyond this.
const MAX_PENDING: usize = 4;

fn read_export(path: &Path) -> Result<serde_json::Map<String, Value>, String> {
    use std::io::Read;
    let f = std::fs::File::open(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let mut bytes = Vec::new();
    // read at most one byte past the limit: the size is checked on what was read, not on
    // metadata that could change in between
    f.take(MAX_IMPORT_BYTES + 1).read_to_end(&mut bytes).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    if bytes.len() as u64 > MAX_IMPORT_BYTES {
        return Err("This file is too large to be a Hi-Way backup".into());
    }
    parse_export(&bytes)
}

fn parse_export(bytes: &[u8]) -> Result<serde_json::Map<String, Value>, String> {
    let Ok(Value::Object(doc)) = serde_json::from_slice::<Value>(bytes) else {
        return Err("This is not a Hi-Way backup file (not a JSON object)".into());
    };
    if doc.get("format").and_then(|v| v.as_str()) != Some(FORMAT) {
        return Err("This is not a Hi-Way backup file".into());
    }
    match doc.get("version").and_then(|v| v.as_u64()) {
        Some(v) if v == VERSION as u64 => Ok(doc),
        Some(v) if v > VERSION as u64 => Err("This backup was made by a newer version of Hi-Way".into()),
        _ => Err("This backup file has an unknown version".into()),
    }
}

/// What a backup file holds, shown before anything is imported.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportInfo {
    /// for import_unlock / import_apply / import_cancel; None for a file without vault data
    token: Option<String>,
    file_name: String,
    kind: String,
    exported_at: Option<String>,
    app_version: Option<String>,
    settings: Option<Value>,
    contains: Option<Value>,
    has_vault: bool,
}

/// An advanced import between its steps: the sealed vault part until it is unlocked, the
/// decrypted (and sanitized) contents after.
struct Pending {
    sealed: vault::SealedExport,
    data: Option<vault::VaultData>,
    /// the images in notes, still sealed (shared: they may be many megabytes)
    images: Arc<Map<String, Value>>,
    seq: u64,
}

static PENDING: Mutex<Option<HashMap<String, Pending>>> = Mutex::new(None);
static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn with_pending<R>(f: impl FnOnce(&mut HashMap<String, Pending>) -> R) -> R {
    let mut g = PENDING.lock().unwrap();
    f(g.get_or_insert_with(HashMap::new))
}

fn remember(sealed: vault::SealedExport, images: Map<String, Value>) -> String {
    let token = uuid::Uuid::new_v4().to_string();
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    with_pending(|m| {
        while m.len() >= MAX_PENDING {
            let Some(oldest) = m.iter().min_by_key(|(_, p)| p.seq).map(|(k, _)| k.clone()) else { break };
            m.remove(&oldest);
        }
        m.insert(token.clone(), Pending { sealed, data: None, images: Arc::new(images), seq });
    });
    token
}

/// Forgets every import in progress, with what was decrypted of it (the vault is being locked).
pub fn forget_all() {
    with_pending(|m| m.clear());
}

const EXPIRED: &str = "This import is no longer open; choose the file again";

fn info_from(mut doc: serde_json::Map<String, Value>, file_name: String) -> Result<ImportInfo, String> {
    let str_at = |doc: &serde_json::Map<String, Value>, k: &str| {
        doc.get(k).and_then(|v| v.as_str()).map(|s| s.chars().take(MAX_EXPORTED_AT).collect::<String>())
    };
    let kind = str_at(&doc, "type").unwrap_or_else(|| "basic".into());
    let exported_at = str_at(&doc, "exportedAt");
    let app_version = doc.get("app").and_then(|a| a.get("version")).and_then(|v| v.as_str()).map(|s| s.chars().take(32).collect());
    let settings = doc.get("settings").filter(|v| v.is_object()).cloned();
    let contains = doc.get("contains").filter(|v| v.is_object()).cloned();
    let images = match doc.remove("images") {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let token = match doc.remove("vault") {
        Some(v @ Value::Object(_)) => {
            let sealed: vault::SealedExport = serde_json::from_value(v).map_err(|e| format!("the backup's vault part is damaged: {e}"))?;
            Some(remember(sealed, images))
        }
        Some(_) => return Err("the backup's vault part is damaged".into()),
        None => None,
    };
    Ok(ImportInfo { has_vault: token.is_some(), token, file_name, kind, exported_at, app_version, settings, contains })
}

/// Asks for a backup file and reads what it holds. None = cancelled.
#[tauri::command]
pub async fn import_pick(window: WebviewWindow) -> Result<Option<ImportInfo>, String> {
    let Some(path) = ask_open_path(&window, "Import backup").await? else {
        return Ok(None);
    };
    let file_name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    let doc = tauri::async_runtime::spawn_blocking(move || read_export(&path)).await.map_err(|e| e.to_string())??;
    info_from(doc, file_name).map(Some)
}

/// Opens the file's vault part with its export password and tells what merge / replace would do.
/// A wrong password can be retried with the same token.
#[tauri::command]
pub async fn import_unlock(token: String, password: String) -> Result<vault::ImportPreview, String> {
    let password = Zeroizing::new(password);
    let sealed = with_pending(|m| m.get(&token).map(|p| p.sealed.clone())).ok_or(EXPIRED)?;
    let data = vault::open_export(sealed, password).await?;
    let preview = vault::preview_import(&data)?;
    with_pending(|m| m.get_mut(&token).map(|p| p.data = Some(data))).ok_or(EXPIRED)?;
    Ok(preview)
}

/// Merges the unlocked contents into (or, with `replace`, puts them in place of) the open vault.
#[tauri::command]
pub async fn import_apply(token: String, replace: bool) -> Result<vault::ImportResult, String> {
    let (data, images) = with_pending(|m| m.get(&token).map(|p| (p.data.clone(), p.images.clone()))).ok_or(EXPIRED)?;
    let data = data.ok_or("Enter the export password first")?;
    let r = vault::blocking(move || {
        // the images first: the vault never holds notes whose images are yet to come
        let written = notes::import_files(&data, &images, replace)?;
        vault::import_data(data, replace).inspect_err(|_| notes::remove_files(&written))
    })
    .await?;
    with_pending(|m| m.remove(&token));
    Ok(r)
}

/// Forgets an import (dialog closed): drops the decrypted contents from memory.
#[tauri::command]
pub async fn import_cancel(token: String) -> Result<(), String> {
    with_pending(|m| m.remove(&token));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RUSTSEC-2026-0650: serde_json before 1.0.157 overflowed the stack on such a file, which
    /// ends the whole app. (A regression crashes this test run instead of failing it.)
    #[test]
    fn deeply_nested_json_is_refused() {
        for (open, close) in [("[", "]"), ("{\"a\":", "}")] {
            for depth in [200, 100_000] {
                let text = format!("{{\"format\":\"{FORMAT}\",\"version\":{VERSION},\"x\":{}1{}}}", open.repeat(depth), close.repeat(depth));
                assert!(parse_export(text.as_bytes()).is_err(), "{open} × {depth}");
            }
        }
    }

    #[test]
    fn default_name_uses_a_well_formed_date_only() {
        assert_eq!(default_file_name("backup", "2026-12-01T10:00:00.000Z"), "hi-way-backup-2026-12-01.json");
        assert_eq!(default_file_name("settings", "..\\..\\evil"), "hi-way-settings.json");
        assert_eq!(default_file_name("settings", "2026/12/01"), "hi-way-settings.json");
        assert_eq!(default_file_name("settings", ""), "hi-way-settings.json");
        assert!(check_exported_at(&"x".repeat(MAX_EXPORTED_AT + 1)).is_err());
        assert!(check_exported_at("2026-12-01\n").is_err());
        assert!(check_exported_at("2026-12-01T10:00:00.000Z").is_ok());
    }

    #[test]
    fn backups_are_not_written_into_the_app_folder() {
        let inside = crate::store::app_dir().unwrap().join("vault.dat");
        assert!(check_target(&inside).unwrap_err().contains("outside"));
        let outside = std::env::temp_dir().join("hi-way-test-backup.json");
        assert!(check_target(&outside).is_ok());
    }

    #[test]
    fn write_json_replaces_atomically_and_leaves_no_temp_file() {
        let dir = std::env::temp_dir().join(format!("hiway-export-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("out.json");
        std::fs::write(&path, "old").unwrap();
        write_json(&path, &json!({ "a": 1 })).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap(), json!({ "a": 1 }));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no temp file left behind");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn headers_are_checked() {
        assert!(parse_export(b"[]").unwrap_err().contains("not a JSON object"));
        assert!(parse_export(br#"{"format":"other","version":1}"#).unwrap_err().contains("not a Hi-Way"));
        assert!(parse_export(br#"{"format":"hi-way-export","version":2}"#).unwrap_err().contains("newer"));
        assert!(parse_export(br#"{"format":"hi-way-export"}"#).unwrap_err().contains("unknown version"));
        let doc = parse_export(br#"{"format":"hi-way-export","version":1,"type":"basic","settings":{"fontSize":12}}"#).unwrap();
        let info = info_from(doc, "x.json".into()).unwrap();
        assert!(info.token.is_none() && !info.has_vault);
        assert_eq!(info.settings.unwrap()["fontSize"], 12);
    }

    #[test]
    fn pending_imports_are_bounded() {
        let sealed = || -> vault::SealedExport {
            serde_json::from_value(json!({
                "encryption": "xchacha20poly1305",
                "kdf": { "alg": "argon2id", "m": 256, "t": 1, "p": 1, "salt": "AAAAAAAAAAAAAAAAAAAAAA==" },
                "nonce": "", "data": ""
            }))
            .unwrap()
        };
        let tokens: Vec<String> = (0..MAX_PENDING + 2).map(|_| remember(sealed(), Map::new())).collect();
        with_pending(|m| {
            assert!(m.len() <= MAX_PENDING);
            assert!(m.contains_key(tokens.last().unwrap()), "the newest import is kept");
        });
        for t in &tokens {
            tauri::async_runtime::block_on(import_cancel(t.clone())).unwrap();
        }
        with_pending(|m| assert!(tokens.iter().all(|t| !m.contains_key(t))));
    }
}
