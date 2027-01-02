//! Locked notes, images in notes (pasted screenshots, drawings), and the Windows notification for
//! reminders.
//!
//! The notes themselves are one of the lists the UI keeps in the vault (vault.rs). One with a
//! `lock` takes the master password to change or delete and, with "hidden", to see more of it
//! than the title. That is enforced here, not in the UI: the UI does not get hidden content
//! before (`for_ui`), and what it sends back does not touch a locked note (`keep_locked`). On
//! disk locked notes are like all others, encrypted with the rest of the vault.
//!
//! Images are not in the vault: it is written as a whole on every change, which would mean
//! megabytes for each word typed. Every image is a file of its own,
//! %APPDATA%\Hi-Way\notes\<id>.img, sealed with XChaCha20-Poly1305 under a random key made for it
//! alone. That key is kept in the vault, so the images open only together with it — and an older
//! copy of the vault opens no image added since.
//!
//! An image file never changes once written; an edited drawing is a new image. Files go away
//! some time after no note uses them any more (`sweep`).

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::ipc::{InvokeBody, Request, Response};
use zeroize::Zeroizing;

use crate::store::Secret;
use crate::vault::{self, VaultData, B64, KEY_LEN, NONCE_LEN};

/// The vault list with the notes.
pub const NOTES: &str = "notes";
/// The vault list with the images' keys. The UI never gets to see it. It sits among the lists,
/// not in a field of its own, because Hi-Way 0.2.0 and older keep lists they don't know but
/// would drop an unknown field — and with it every image.
pub const KEYS: &str = "noteImages";

const MAX_IMAGE: usize = 10 * 1024 * 1024;
/// All images together. An export holds them all, so the limit on imported files depends on it.
pub const MAX_TOTAL: u64 = 200 * 1024 * 1024;
/// How long an image that no note uses is kept: Undo may bring it back, and a new image is
/// stored a moment before the note it is in.
const KEEP_UNUSED_SECS: u64 = 24 * 60 * 60;

const MAGIC: &[u8] = b"HWNIMG1\n";

/// What the vault knows about an image.
#[derive(Serialize, Deserialize, Clone)]
struct ImageKey {
    id: String,
    /// base64
    key: Secret,
    size: u64,
    /// unix time since when no note uses it
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unused: Option<u64>,
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn dir() -> Result<PathBuf, String> {
    Ok(crate::store::app_dir()?.join("notes"))
}

/// Ids become file names, and may come from a backup file: nothing but a plain UUID will do.
fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == id)
}

fn file_of(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if valid_id(id) { Ok(dir.join(format!("{id}.img"))) } else { Err("invalid image id".into()) }
}

// ───────────────────────── locked notes ─────────────────────────

/// What the UI is given of a note whose content is hidden.
const VISIBLE: [&str; 9] = ["id", "title", "lock", "color", "labels", "pinned", "reminder", "created", "updated"];
/// What can be changed in a locked note all the same.
const FREE: [&str; 4] = ["color", "labels", "pinned", "reminder"];
/// Set on a note that was given to the UI without its content. It comes back with the list, and
/// says that the content missing from it was not deleted.
const WITHHELD: &str = "withheld";

/// Ids of the locked notes that are open: the master password was entered for them. They stay so
/// while the whole vault is locked, which takes the same password to open again.
static OPENED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

fn id_of(note: &Value) -> Option<&str> {
    note.get("id")?.as_str()
}

fn lock_of(note: &Value) -> Option<&str> {
    note.get("lock")?.as_str().filter(|l| ["shown", "hidden"].contains(l))
}

fn is_locked(note: &Value, opened: &BTreeSet<String>) -> bool {
    lock_of(note).is_some() && id_of(note).is_some_and(|id| !opened.contains(id))
}

/// The notes as the UI may have them: those with hidden content without it.
pub fn for_ui(notes: &Value) -> Value {
    without_hidden(notes, &OPENED.lock().unwrap())
}

fn without_hidden(notes: &Value, opened: &BTreeSet<String>) -> Value {
    let Some(list) = notes.as_array() else { return notes.clone() };
    let note = |n: &Value| {
        if lock_of(n) != Some("hidden") || !is_locked(n, opened) {
            return n.clone();
        }
        let mut out: Map<String, Value> = VISIBLE.iter().filter_map(|k| Some((k.to_string(), n.get(*k)?.clone()))).collect();
        out.insert(WITHHELD.into(), true.into());
        Value::Object(out)
    };
    list.iter().map(note).collect()
}

/// `incoming` is about to take the place of the notes in `d`: puts back what the UI cannot have
/// changed or deleted, or did not have.
pub fn keep_locked(d: &VaultData, incoming: &mut Value) {
    if let Some(stored) = d.items.get(NOTES) {
        put_back(stored, incoming, &OPENED.lock().unwrap());
    }
}

fn put_back(stored: &Value, incoming: &mut Value, opened: &BTreeSet<String>) {
    let (Some(stored), Some(list)) = (stored.as_array(), incoming.as_array_mut()) else { return };
    let withheld = |n: &Value| n.get(WITHHELD).is_some();
    for (i, note) in stored.iter().enumerate() {
        let Some(id) = id_of(note) else { continue };
        let locked = is_locked(note, opened);
        match list.iter_mut().find(|n| id_of(n) == Some(id)) {
            Some(new) if locked || withheld(new) => {
                let mut kept = note.clone();
                for key in FREE {
                    if let Some(v) = new.get(key) {
                        kept[key] = v.clone();
                    }
                }
                *new = kept;
            }
            Some(_) => {}
            None if locked => list.insert(i.min(list.len()), note.clone()),
            None => {}
        }
    }
    // without the note it was made from, there is nothing in it
    list.retain(|n| !withheld(n));
}

/// Takes the locks off all notes in `d`.
pub fn remove_locks(d: &mut VaultData) {
    for note in d.items.get_mut(NOTES).and_then(|v| v.as_array_mut()).into_iter().flatten() {
        if let Some(note) = note.as_object_mut() {
            note.remove("lock");
        }
    }
}

pub fn lock_all() {
    OPENED.lock().unwrap().clear();
}

/// Opens a locked note with the master password: returns all of it, and from now on it can be
/// changed and deleted, until `note_lock`.
#[tauri::command]
pub async fn note_unlock(id: String, password: String) -> Result<Value, String> {
    vault::check_master_password(Zeroizing::new(password)).await?;
    vault::read(|d| {
        let notes = d.items.get(NOTES).and_then(|v| v.as_array());
        let note = notes.into_iter().flatten().find(|n| id_of(n) == Some(&id)).ok_or("This note is no longer there")?;
        OPENED.lock().unwrap().insert(id.clone());
        Ok(note.clone())
    })?
}

/// The note is closed. If it has a lock, that is in force (again).
#[tauri::command]
pub async fn note_lock(id: String) {
    OPENED.lock().unwrap().remove(&id);
}

// ───────────────────────── the list of keys ─────────────────────────

fn keys(d: &VaultData) -> Vec<ImageKey> {
    let list = d.items.get(KEYS).and_then(|v| v.as_array());
    list.map_or(vec![], |a| a.iter().filter_map(|v| ImageKey::deserialize(v).ok()).collect())
}

fn set_keys(d: &mut VaultData, list: &[ImageKey]) -> Result<(), String> {
    let list = serde_json::to_value(list).map_err(|e| e.to_string())?;
    d.items.put(KEYS.into(), list);
    Ok(())
}

/// Ids of the images the notes use, those in their earlier versions included.
fn used_by(notes: Option<&Value>) -> HashSet<String> {
    fn walk(v: &Value, found: &mut HashSet<String>) {
        match v {
            Value::Array(a) => a.iter().for_each(|v| walk(v, found)),
            Value::Object(o) => {
                if let Some(images) = o.get("images").and_then(|i| i.as_array()) {
                    found.extend(images.iter().filter_map(|i| i.get("id")?.as_str()).map(String::from));
                }
                o.values().for_each(|v| walk(v, found));
            }
            _ => {}
        }
    }
    let mut found = HashSet::new();
    if let Some(v) = notes {
        walk(v, &mut found);
    }
    found
}

/// Runs with every change to the notes: forgets images that no note has used for a while.
/// Returns their ids, for `remove_files` once the vault is written.
pub fn sweep(d: &mut VaultData) -> Result<Vec<String>, String> {
    sweep_at(d, now())
}

fn sweep_at(d: &mut VaultData, now: u64) -> Result<Vec<String>, String> {
    let mut list = keys(d);
    if list.is_empty() {
        return Ok(vec![]);
    }
    let used = used_by(d.items.get(NOTES));
    let mut gone = Vec::new();
    list.retain_mut(|k| {
        if used.contains(&k.id) {
            k.unused = None;
            return true;
        }
        let since = *k.unused.get_or_insert(now);
        let keep = now.saturating_sub(since) < KEEP_UNUSED_SECS;
        if !keep {
            gone.push(k.id.clone());
        }
        keep
    });
    set_keys(d, &list)?;
    Ok(gone)
}

pub fn remove_files(ids: &[String]) {
    if let (false, Ok(dir)) = (ids.is_empty(), dir()) {
        remove_from(&dir, ids);
    }
}

fn remove_from(dir: &Path, ids: &[String]) {
    for path in ids.iter().filter_map(|id| file_of(dir, id).ok()) {
        let _ = std::fs::remove_file(path);
    }
}

// ───────────────────────── image files ─────────────────────────

/// PNG, JPEG, GIF or WebP, told by the first bytes.
fn is_image(b: &[u8]) -> bool {
    b.starts_with(b"\x89PNG\r\n\x1a\n")
        || b.starts_with(&[0xff, 0xd8, 0xff])
        || b.starts_with(b"GIF87a")
        || b.starts_with(b"GIF89a")
        || (b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP".as_slice()))
}

fn check_image(b: &[u8]) -> Result<(), String> {
    if b.len() > MAX_IMAGE {
        return Err(format!("The image is larger than {} MB", MAX_IMAGE / 1024 / 1024));
    }
    if is_image(b) { Ok(()) } else { Err("Only PNG, JPEG, GIF and WebP images can be added".into()) }
}

fn check_total(used: u64, more: u64) -> Result<(), String> {
    if used.saturating_add(more) > MAX_TOTAL {
        return Err(format!("The images in your notes would take more than {} MB. Delete some first", MAX_TOTAL / 1024 / 1024));
    }
    Ok(())
}

fn total(list: &[ImageKey]) -> u64 {
    list.iter().fold(0, |sum, k| sum.saturating_add(k.size))
}

/// Ties the contents to the id: one image file cannot be passed off as another.
fn aad(id: &str) -> Vec<u8> {
    format!("hi-way-note-image/1/{id}").into_bytes()
}

fn seal_image(id: &str, image: &[u8]) -> Result<(Secret, Vec<u8>), String> {
    let key = Zeroizing::new(vault::random::<KEY_LEN>());
    let (nonce, sealed) = vault::seal(&key, image, &aad(id))?;
    Ok((Zeroizing::new(B64.encode(*key)), [MAGIC, &nonce, &sealed].concat()))
}

fn key_bytes(key: &str) -> Option<Zeroizing<[u8; KEY_LEN]>> {
    let bytes = Zeroizing::new(B64.decode(key).ok()?);
    Some(Zeroizing::new(bytes.as_slice().try_into().ok()?))
}

fn open_image(id: &str, key: &str, file: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let (nonce, sealed) = file.strip_prefix(MAGIC)?.split_at_checked(NONCE_LEN)?;
    vault::open_sealed(&*key_bytes(key)?, nonce, sealed, &aad(id))
}

/// Writes a new image file, whole or not at all.
fn write_file(dir: &Path, id: &str, file: &[u8]) -> Result<(), String> {
    let path = file_of(dir, id)?;
    let tmp = path.with_extension("tmp");
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        std::fs::create_dir_all(dir)?;
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(file)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, &path)
    };
    write().map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("cannot write {}: {e}", path.display())
    })
}

// ───────────────────────── commands ─────────────────────────

/// Stores an image (the request's raw body); returns its id. It is kept for a day without a
/// note that uses it.
#[tauri::command]
pub async fn note_image_add(request: Request<'_>) -> Result<String, String> {
    let image = Zeroizing::new(match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        // how Tauri sends bytes when its own protocol is not available
        InvokeBody::Json(v) => Vec::<u8>::deserialize(v).map_err(|_| "expected the bytes of an image")?,
    });
    vault::blocking(move || {
        check_image(&image)?;
        let size = image.len() as u64;
        vault::read(|d| check_total(total(&keys(d)), size))??;
        let id = uuid::Uuid::new_v4().to_string();
        let (key, file) = seal_image(&id, &image)?;
        write_file(&dir()?, &id, &file)?;
        let added = vault::update(|d| {
            let mut list = keys(d);
            list.push(ImageKey { id: id.clone(), key, size, unused: Some(now()) });
            set_keys(d, &list)
        });
        match added {
            Ok(()) => Ok(id),
            Err(e) => {
                remove_files(&[id]);
                Err(e)
            }
        }
    })
    .await
}

/// The bytes of an image.
#[tauri::command]
pub async fn note_image_get(id: String) -> Result<Response, String> {
    let mut image = vault::blocking(move || {
        let key = vault::read(|d| keys(d).into_iter().find(|k| k.id == id).map(|k| k.key))?.ok_or("This image is no longer there")?;
        let path = file_of(&dir()?, &id)?;
        let file = std::fs::read(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        open_image(&id, &key, &file).ok_or_else(|| format!("{} is damaged", path.display()))
    })
    .await?;
    Ok(Response::new(std::mem::take(&mut *image)))
}

/// Tells through Windows that a reminder is due; a click on it brings the window up. It says
/// nothing of the note: Windows keeps notifications on disk, outside the vault, and shows them
/// on its lock screen.
#[tauri::command]
pub async fn note_reminder_notify(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri::Manager;
        use tauri_winrt_notification::Toast;
        // Windows shows notifications of apps it knows from the Start menu only, where the
        // installer puts Hi-Way under this id. `tauri dev` has to borrow PowerShell's.
        let app_id = if tauri::is_dev() { Toast::POWERSHELL_APP_ID.to_string() } else { window.config().identifier.clone() };
        vault::blocking(move || {
            Toast::new(&app_id)
                .title("Hi-Way")
                .text1("A note reminder is due")
                .on_activated(move |_| {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                    Ok(())
                })
                .show()
                .map_err(|e| format!("Windows did not show the reminder: {e}"))
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Ok(())
    }
}

// ───────────────────────── backup files ─────────────────────────

/// The images the notes in `d` use, for a backup file: id → the file as it is (base64). They stay
/// sealed; their keys are in the backup's vault part.
pub fn export_files(d: &VaultData) -> Result<Map<String, Value>, String> {
    if keys(d).is_empty() { Ok(Map::new()) } else { export_from(&dir()?, d) }
}

fn export_from(dir: &Path, d: &VaultData) -> Result<Map<String, Value>, String> {
    let used = used_by(d.items.get(NOTES));
    let mut out = Map::new();
    for k in keys(d).into_iter().filter(|k| used.contains(&k.id)) {
        let path = file_of(dir, &k.id)?;
        match std::fs::read(&path) {
            Ok(file) => drop(out.insert(k.id, B64.encode(file).into())),
            // gone already: no reason to refuse a backup of all the rest
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
        }
    }
    Ok(out)
}

/// Whether an entry of the key list from a backup file can be used.
pub fn valid_key(v: &Value) -> bool {
    ImageKey::deserialize(v).is_ok_and(|k| valid_id(&k.id) && key_bytes(&k.key).is_some() && k.size <= MAX_IMAGE as u64)
}

/// Puts a backup's images in place, before `incoming` goes into the vault. What does not open
/// with its key, or is no image, is left out. Returns the ids of the files written.
pub fn import_files(incoming: &VaultData, files: &Map<String, Value>, replace: bool) -> Result<Vec<String>, String> {
    if files.is_empty() {
        return Ok(vec![]);
    }
    let here = if replace { vec![] } else { vault::read(keys)? };
    import_to(&dir()?, &here, incoming, files)
}

fn import_to(dir: &Path, here: &[ImageKey], incoming: &VaultData, files: &Map<String, Value>) -> Result<Vec<String>, String> {
    let used = used_by(incoming.items.get(NOTES));
    let new: Vec<ImageKey> =
        keys(incoming).into_iter().filter(|k| used.contains(&k.id) && !here.iter().any(|h| h.id == k.id)).collect();
    check_total(total(here), total(&new))?;
    let mut written = Vec::new();
    for k in new {
        // Never over an existing file: it is this same image, or one that the vault here (or a
        // copy of it put aside) still needs.
        if file_of(dir, &k.id)?.exists() {
            continue;
        }
        let Some(file) = files.get(&k.id).and_then(|v| v.as_str()).and_then(|s| B64.decode(s).ok()) else { continue };
        if !open_image(&k.id, &k.key, &file).is_some_and(|image| check_image(&image).is_ok()) {
            continue;
        }
        if let Err(e) = write_file(dir, &k.id, &file) {
            remove_from(dir, &written);
            return Err(e);
        }
        written.push(k.id);
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n and the rest";

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Temp {
            Temp(std::env::temp_dir().join(format!("hiway-notes-test-{}", uuid::Uuid::new_v4())))
        }
        fn files(&self) -> usize {
            std::fs::read_dir(&self.0).map_or(0, |d| d.count())
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A vault with one image in `dir`, used by one note.
    fn vault_with_image(dir: &Path) -> (VaultData, String) {
        let id = uuid::Uuid::new_v4().to_string();
        let (key, file) = seal_image(&id, PNG).unwrap();
        write_file(dir, &id, &file).unwrap();
        let mut d = VaultData::default();
        d.items.put(NOTES.into(), json!([{ "id": "n1", "images": [{ "id": id }] }]));
        set_keys(&mut d, &[ImageKey { id: id.clone(), key, size: PNG.len() as u64, unused: None }]).unwrap();
        (d, id)
    }

    fn read_back(dir: &Path, d: &VaultData, id: &str) -> Option<Vec<u8>> {
        let key = keys(d).into_iter().find(|k| k.id == id)?.key;
        let file = std::fs::read(file_of(dir, id).ok()?).ok()?;
        open_image(id, &key, &file).map(|b| b.to_vec())
    }

    fn opened(ids: &[&str]) -> BTreeSet<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    /// One without a lock, one that can be read, one that is hidden.
    fn locked_notes() -> Value {
        json!([
            { "id": "a", "title": "A", "body": "a", "lock": null, "pinned": false },
            { "id": "s", "title": "S", "body": "s", "lock": "shown", "pinned": false, "updated": 5 },
            { "id": "h", "title": "H", "body": "h", "items": ["h"], "images": [{ "id": "i" }], "versions": ["h"], "lock": "hidden", "pinned": false, "updated": 5 },
        ])
    }

    #[test]
    fn hidden_content_is_not_given_out() {
        let notes = locked_notes();
        let ui = without_hidden(&notes, &opened(&[]));
        assert_eq!((&ui[0], &ui[1]), (&notes[0], &notes[1]));
        assert_eq!(ui[2], json!({ "id": "h", "title": "H", "lock": "hidden", "pinned": false, "updated": 5, "withheld": true }));
        assert_eq!(without_hidden(&notes, &opened(&["h"])), notes, "open: all of it");
        assert_eq!(without_hidden(&json!("x"), &opened(&[])), json!("x"));
    }

    #[test]
    fn locked_notes_cannot_be_changed_or_deleted() {
        let stored = locked_notes();
        let save = |mut new: Value, open: &[&str]| {
            put_back(&stored, &mut new, &opened(open));
            new
        };
        // what the UI was given comes back: nothing changes
        assert_eq!(save(without_hidden(&stored, &opened(&[])), &[]), stored);

        let changed = json!([
            { "id": "new", "title": "N" },
            { "id": "a", "title": "A2" },
            { "id": "s", "title": "S2", "body": "", "lock": null, "pinned": true, "updated": 9 },
            { "id": "h", "title": "H2", "lock": "shown", "reminder": { "at": 1 } },
        ]);
        let mut want = json!([{ "id": "new", "title": "N" }, { "id": "a", "title": "A2" }, stored[1], stored[2]]);
        want[2]["pinned"] = true.into(); // pins, colours, labels and reminders go on working
        want[3]["reminder"] = json!({ "at": 1 });
        assert_eq!(save(changed.clone(), &[]), want);
        assert_eq!(save(changed.clone(), &["s", "h"]), changed, "open: everything goes");

        assert_eq!(save(json!([]), &[]), json!([stored[1], stored[2]]), "only the one without a lock can go");
        assert_eq!(save(json!([]), &["h"]), json!([stored[1]]));
    }

    #[test]
    fn content_that_was_withheld_is_never_lost() {
        let mut stored = locked_notes();
        let list = without_hidden(&stored, &opened(&[]));
        // it was opened meanwhile, and the list from before is saved
        let mut late = list.clone();
        put_back(&stored, &mut late, &opened(&["h"]));
        assert_eq!(late, stored);
        // or the master password was removed, and the locks with it
        let mut d = VaultData::default();
        d.items.put(NOTES.into(), stored.clone());
        remove_locks(&mut d);
        stored = d.items[NOTES].clone();
        assert!(stored.as_array().unwrap().iter().all(|n| n.get("lock").is_none()));
        let mut late = list.clone();
        put_back(&stored, &mut late, &opened(&[]));
        assert_eq!(late[2], stored[2]);
        // the note is gone: an empty shell of it does not stay behind
        let mut late = json!([list[2]]);
        put_back(&json!([]), &mut late, &opened(&[]));
        assert_eq!(late, json!([]));
    }

    #[test]
    fn images_of_hidden_notes_stay() {
        let t = Temp::new();
        let (mut d, _) = vault_with_image(&t.0);
        let mut notes = d.items[NOTES].clone();
        notes[0]["lock"] = "hidden".into();
        d.items.put(NOTES.into(), notes);
        let mut list = without_hidden(&d.items[NOTES], &opened(&[]));
        put_back(&d.items[NOTES], &mut list, &opened(&[]));
        d.items.put(NOTES.into(), list);
        sweep_at(&mut d, 1000).unwrap();
        assert!(keys(&d)[0].unused.is_none());
    }

    #[test]
    fn images_are_sealed_each_under_its_own_key() {
        let (a, b) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());
        let (key_a, file_a) = seal_image(&a, PNG).unwrap();
        let (key_b, _) = seal_image(&b, PNG).unwrap();
        assert!(!file_a.windows(4).any(|w| w == b"PNG\r"), "stored in the clear");
        assert_eq!(open_image(&a, &key_a, &file_a).unwrap().as_slice(), PNG);
        assert!(open_image(&a, &key_b, &file_a).is_none(), "another image's key");
        assert!(open_image(&b, &key_a, &file_a).is_none(), "passed off as another image");
        let mut bad = file_a.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(open_image(&a, &key_a, &bad).is_none(), "tampered with");
        for cut in [0, 5, MAGIC.len(), MAGIC.len() + 10, file_a.len() - 1] {
            assert!(open_image(&a, &key_a, &file_a[..cut]).is_none(), "cut off at {cut}");
        }
    }

    #[test]
    fn ids_cannot_lead_out_of_the_folder() {
        for id in ["", "..", "..\\..\\vault", "../x", "C:\\x", "con", "a/b", "{2c5ea4c0-4067-11e9-8bad-9b1deb4d3b7d}", "2C5EA4C0-4067-11E9-8BAD-9B1DEB4D3B7D"] {
            assert!(file_of(Path::new("x"), id).is_err(), "{id}");
        }
        assert!(file_of(Path::new("x"), "2c5ea4c0-4067-11e9-8bad-9b1deb4d3b7d").is_ok());
    }

    #[test]
    fn only_images_of_a_sane_size_are_taken() {
        for ok in [PNG, b"\xff\xd8\xff\xe0....", b"GIF89a...", b"RIFF\x10\0\0\0WEBPVP8 "] {
            assert!(check_image(ok).is_ok());
        }
        for bad in [b"".as_slice(), b"<svg onload=x>", b"RIFF\x10\0\0\0WAVE", b"RIFF", b"MZ\x90"] {
            assert!(check_image(bad).is_err());
        }
        let mut big = PNG.to_vec();
        big.resize(MAX_IMAGE + 1, 0);
        assert!(check_image(&big).unwrap_err().contains("larger"));
        assert!(check_total(MAX_TOTAL - 5, 5).is_ok());
        assert!(check_total(MAX_TOTAL - 5, 6).is_err());
        assert!(check_total(u64::MAX, 1).is_err(), "sizes from a file must not wrap around");
    }

    #[test]
    fn unused_images_go_after_a_day_and_come_back_with_undo() {
        let t = Temp::new();
        let (mut d, id) = vault_with_image(&t.0);
        let notes = d.items[NOTES].clone();
        assert!(sweep_at(&mut d, 1000).unwrap().is_empty());
        assert!(keys(&d)[0].unused.is_none());

        d.items.put(NOTES.into(), json!([]));
        assert!(sweep_at(&mut d, 1000).unwrap().is_empty());
        assert_eq!(keys(&d)[0].unused, Some(1000));
        assert!(sweep_at(&mut d, 1000 + KEEP_UNUSED_SECS - 1).unwrap().is_empty());
        assert!(sweep_at(&mut d, 10).unwrap().is_empty(), "the clock was set back");

        d.items.put(NOTES.into(), notes); // undone
        assert!(sweep_at(&mut d, 1000 + KEEP_UNUSED_SECS).unwrap().is_empty());
        assert!(keys(&d)[0].unused.is_none(), "the day starts anew next time");

        // an earlier version of a note still shows it
        d.items.put(NOTES.into(), json!([{ "id": "n1", "images": [], "versions": [{ "images": [{ "id": id }] }] }]));
        assert!(sweep_at(&mut d, 5000).unwrap().is_empty());
        assert!(keys(&d)[0].unused.is_none());

        d.items.put(NOTES.into(), json!([{ "id": "n1", "title": id }]));
        assert!(sweep_at(&mut d, 5000).unwrap().is_empty());
        let gone = sweep_at(&mut d, 5000 + KEEP_UNUSED_SECS).unwrap();
        assert_eq!(gone, [id]);
        assert!(keys(&d).is_empty());
        remove_from(&t.0, &gone);
        assert_eq!(t.files(), 0);
    }

    #[test]
    fn a_backup_carries_the_images_to_another_pc() {
        let (from, to) = (Temp::new(), Temp::new());
        let (d, id) = vault_with_image(&from.0);
        let files = export_from(&from.0, &d).unwrap();
        assert_eq!(files.len(), 1);

        assert_eq!(import_to(&to.0, &[], &d, &files).unwrap(), [id.clone()]);
        assert_eq!(read_back(&to.0, &d, &id).unwrap(), PNG);
        assert_eq!(to.files(), 1, "no temp file left behind");
        assert!(import_to(&to.0, &[], &d, &files).unwrap().is_empty(), "there already: nothing written");
        assert!(import_to(&Temp::new().0, &keys(&d), &d, &files).unwrap().is_empty(), "a merge keeps the image here");
        // a lost file does not stand in the way of a backup
        std::fs::remove_file(file_of(&from.0, &id).unwrap()).unwrap();
        assert!(export_from(&from.0, &d).unwrap().is_empty());
    }

    #[test]
    fn forged_images_in_a_backup_are_left_out() {
        let (from, to) = (Temp::new(), Temp::new());
        let (d, id) = vault_with_image(&from.0);
        let import = |d: &VaultData, file: Value| import_to(&to.0, &[], d, &Map::from_iter([(id.clone(), file)])).unwrap();
        assert!(import(&d, json!("not base64!")).is_empty());
        assert!(import(&d, json!(7)).is_empty());
        assert!(import(&d, json!(B64.encode(b"some other file"))).is_empty());
        // sealed correctly, but no image
        let (key, file) = seal_image(&id, b"MZ program").unwrap();
        let mut evil = d.clone();
        set_keys(&mut evil, &[ImageKey { id: id.clone(), key, size: 10, unused: None }]).unwrap();
        assert!(import(&evil, json!(B64.encode(file))).is_empty());
        assert_eq!(to.files(), 0);

        let key = B64.encode([7u8; KEY_LEN]);
        assert!(valid_key(&json!({ "id": id, "key": key, "size": 5 })));
        for bad in [
            json!({ "id": "..\\vault", "key": key, "size": 5 }),
            json!({ "id": id, "key": "c2hvcnQ=", "size": 5 }),
            json!({ "id": id, "key": key, "size": MAX_IMAGE + 1 }),
            json!({ "id": id, "key": key }),
            json!("x"),
        ] {
            assert!(!valid_key(&bad), "{bad}");
        }
    }
}
