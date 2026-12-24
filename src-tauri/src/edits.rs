//! Remote files opened for editing. Each gets a private folder `<root>\<uuid>\` under the temp
//! folder with a plain, unencrypted copy of the file, so it must not stay there for longer than
//! needed. Beside it is `<uuid>.state`:
//!   * It holds the modification time of the version the server has. A copy changed since then
//!     may be the only place those changes exist, so it is kept and reported, never deleted
//!     unasked.
//!   * It stays locked while the file is being edited. That tells an edit in progress in another
//!     Hi-Way window from one left behind by a crash: the system drops the lock with the
//!     process, however that ends.

use std::collections::HashMap;
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{ErrorKind, Read, Seek, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::Serialize;

use crate::sftp::{is_part_name, local_mtime, safe_local_name};

/// Folders without a state file were made by an earlier Hi-Way. Younger ones are left alone:
/// that Hi-Way may still be running.
const SURELY_LEFT_BEHIND: Duration = Duration::from_secs(24 * 60 * 60);
/// Without a state, a copy counts as unchanged if it is no newer than its folder plus the time a
/// download takes at least; nobody opens, changes and saves a file faster than this.
const DOWNLOADING: Duration = Duration::from_secs(2);

static EDITS: LazyLock<Edits> = LazyLock::new(|| Edits::at(std::env::temp_dir().join("hi-way-edit")));

/// A copy with changes that may not have reached the server.
#[derive(Serialize, Debug, PartialEq)]
pub struct Leftover {
    path: String,
    name: String,
    /// last saved, in milliseconds
    modified: Option<f64>,
}

struct Edits {
    root: PathBuf,
    /// the state files of the edits open in this process, each locked
    open: Mutex<HashMap<String, File>>,
}

enum Claim {
    /// being edited: here, or in another Hi-Way window
    InUse,
    /// not in use; locked by us now
    Free(File),
    NoState,
}

impl Edits {
    fn at(root: PathBuf) -> Edits {
        Edits { root, open: Mutex::default() }
    }

    fn state_path(&self, id: &str) -> PathBuf {
        self.root.join(format!("{id}.state"))
    }

    /// Held while edit folders are made, judged or removed, so that no two Hi-Way processes do
    /// so at once.
    fn lock_root(&self) -> Result<File, String> {
        let fail = |e: std::io::Error| format!("{}: {e}", self.root.display());
        std::fs::create_dir_all(&self.root).map_err(fail)?;
        let f = OpenOptions::new().write(true).create(true).truncate(false).open(self.root.join("lock")).map_err(fail)?;
        f.lock().map_err(fail)?;
        Ok(f)
    }

    /// The id (folder name) of the edit that `path` belongs to.
    fn id_of(&self, path: &Path) -> Result<String, String> {
        let dir = edit_dir_of(&self.root, path).ok_or("not an edit temp file")?;
        Ok(dir.file_name().unwrap_or_default().to_string_lossy().into_owned())
    }

    /// A fresh, private path for the remote file `name`: one folder per file, so two files with
    /// the same name never collide. The name is sanitized like a download.
    fn create(&self, name: &str) -> Result<PathBuf, String> {
        let name = safe_local_name(name)?;
        let _root = self.lock_root()?;
        let id = uuid::Uuid::new_v4().to_string();
        let (dir, state_path) = (self.root.join(&id), self.state_path(&id));
        let fail = |e: std::io::Error| format!("{}: {e}", dir.display());
        let state = OpenOptions::new().read(true).write(true).create_new(true).open(&state_path).map_err(fail)?;
        state.try_lock().map_err(|e| fail(e.into()))?;
        std::fs::create_dir(&dir).map_err(fail)?;
        self.open.lock().unwrap().insert(id, state);
        Ok(dir.join(name))
    }

    fn claim(&self, id: &str) -> Result<Claim, String> {
        let path = self.state_path(id);
        let fail = |e: std::io::Error| format!("{}: {e}", path.display());
        match OpenOptions::new().read(true).write(true).open(&path) {
            Ok(f) => match f.try_lock() {
                Ok(()) => Ok(Claim::Free(f)),
                Err(TryLockError::WouldBlock) => Ok(Claim::InUse),
                Err(TryLockError::Error(e)) => Err(fail(e)),
            },
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Claim::NoState),
            Err(e) => Err(fail(e)),
        }
    }

    /// Notes that the server has the version of the copy saved at `mtime`.
    fn synced(&self, path: &Path, mtime: u64) -> Result<(), String> {
        let id = self.id_of(path)?;
        if let Some(f) = self.open.lock().unwrap().get_mut(&id) {
            return write_state(f, mtime).map_err(|e| e.to_string());
        }
        // the pane was closed while its last upload was finishing
        let _root = self.lock_root()?;
        match self.claim(&id)? {
            Claim::Free(mut f) => write_state(&mut f, mtime).map_err(|e| e.to_string()),
            Claim::InUse | Claim::NoState => Ok(()),
        }
    }

    /// Ends an edit: removes its folder, unless something in it may not be on the server.
    fn close(&self, path: &Path) -> Result<Vec<Leftover>, String> {
        let id = self.id_of(path)?;
        let _root = self.lock_root()?;
        let mine = self.open.lock().unwrap().remove(&id);
        let claim = mine.map_or_else(|| self.claim(&id), |f| Ok(Claim::Free(f)))?;
        self.settle(&id, claim)
    }

    /// Ends every edit open in this process.
    fn close_all(&self) {
        let open = std::mem::take(&mut *self.open.lock().unwrap());
        if open.is_empty() {
            return;
        }
        let Ok(_root) = self.lock_root() else { return };
        for (id, f) in open {
            let _ = self.settle(&id, Claim::Free(f)); // what stays is found at the next start
        }
    }

    /// Removes what earlier runs left behind. Returns the copies kept because their changes may
    /// not be on the server.
    fn sweep(&self) -> Result<Vec<Leftover>, String> {
        if !self.root.exists() {
            return Ok(vec![]);
        }
        let _root = self.lock_root()?;
        let mut kept = Vec::new();
        for e in std::fs::read_dir(&self.root).map_err(|e| format!("{}: {e}", self.root.display()))?.flatten() {
            let Ok(name) = e.file_name().into_string() else { continue };
            if let Some(id) = name.strip_suffix(".state") {
                let alone = is_id(id) && !self.root.join(id).exists();
                if alone && matches!(self.claim(id), Ok(Claim::Free(_))) {
                    let _ = std::fs::remove_file(e.path());
                }
                continue;
            }
            // (a link or junction is not a folder here, so nothing outside is ever looked at)
            if !is_id(&name) || !e.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let Ok(claim) = self.claim(&name) else { continue };
            if matches!(claim, Claim::NoState) && !older_than(&e.path(), SURELY_LEFT_BEHIND) {
                continue;
            }
            kept.extend(self.settle(&name, claim).unwrap_or_default());
        }
        kept.sort_by(|a, b| b.modified.partial_cmp(&a.modified).unwrap_or(std::cmp::Ordering::Equal));
        Ok(kept)
    }

    /// Deletes one kept copy (the user said so), and its folder with the last one.
    fn discard(&self, path: &Path) -> Result<(), String> {
        let id = self.id_of(path)?;
        let _root = self.lock_root()?;
        let claim = self.claim(&id)?;
        if matches!(claim, Claim::InUse) {
            return Err("This file is still open for editing in Hi-Way".into());
        }
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(format!("{}: {e}", path.display())),
            _ => {}
        }
        self.settle(&id, claim).map(|_| ())
    }

    /// Removes an edit's folder if the server has everything in it; otherwise says what it lacks.
    fn settle(&self, id: &str, claim: Claim) -> Result<Vec<Leftover>, String> {
        let synced = match claim {
            Claim::InUse => return Ok(vec![]),
            Claim::NoState => None,
            Claim::Free(f) => read_state(f), // and closes it, so that it can be removed
        };
        let dir = self.root.join(id);
        let kept = unsaved(&dir, synced)?;
        if !kept.is_empty() {
            return Ok(kept);
        }
        let gone = |r: std::io::Result<()>, p: &Path| match r {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(format!("{}: {e}", p.display())),
            _ => Ok(()),
        };
        // the state last: if the folder cannot be removed now, the next start tries again
        gone(std::fs::remove_dir_all(&dir), &dir)?;
        let state = self.state_path(id);
        gone(std::fs::remove_file(&state), &state)?;
        Ok(kept)
    }
}

/// The per-file folder of a path made by `Edits::create`, i.e. exactly
/// `<root>\<uuid>\<name>` → `<root>\<uuid>`; None for anything else.
/// `Path::parent` is purely lexical, so a plain "grandparent is the root" check also accepts
/// `<root>\..\x` — whose parent `<root>\..` is the whole temp folder.
fn edit_dir_of<'a>(root: &Path, p: &'a Path) -> Option<&'a Path> {
    let rest = p.strip_prefix(root).ok()?;
    let mut comps = rest.components();
    let (Some(Component::Normal(dir)), Some(Component::Normal(_)), None) = (comps.next(), comps.next(), comps.next()) else {
        return None;
    };
    is_id(dir.to_str()?).then(|| p.parent())?
}

fn is_id(name: &str) -> bool {
    uuid::Uuid::parse_str(name).is_ok()
}

fn older_than(p: &Path, age: Duration) -> bool {
    std::fs::metadata(p).and_then(|m| m.created()).is_ok_and(|t| t.elapsed().is_ok_and(|e| e > age))
}

fn mtime_of(p: &Path) -> Option<u64> {
    local_mtime(p.to_string_lossy().into_owned()).map(|ms| ms as u64)
}

fn write_state(f: &mut File, mtime: u64) -> std::io::Result<()> {
    f.rewind()?;
    f.set_len(0)?;
    f.write_all(mtime.to_string().as_bytes())
}

fn read_state(mut f: File) -> Option<u64> {
    let mut s = String::new();
    f.rewind().ok()?; // it may have been written through the same handle
    f.read_to_string(&mut s).ok()?;
    s.trim().parse().ok()
}

/// What is in an edit folder that the server may not have: the copy, if it was changed after
/// `synced`, and anything else that was saved there. When in doubt it is on the list.
fn unsaved(dir: &Path, synced: Option<u64>) -> Result<Vec<Leftover>, String> {
    let fail = |e: std::io::Error| format!("{}: {e}", dir.display());
    let entries = match std::fs::read_dir(dir) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(vec![]),
        r => r.map_err(fail)?,
    };
    let newest_unchanged = std::fs::metadata(dir)
        .and_then(|m| m.created())
        .ok()
        .and_then(|t| (t + DOWNLOADING).duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);
    let mut out = Vec::new();
    for e in entries {
        let e = e.map_err(fail)?;
        let (path, name) = (e.path(), e.file_name().to_string_lossy().into_owned());
        if is_part_name(&name) {
            continue; // an unfinished download
        }
        let mtime = mtime_of(&path);
        let unchanged = match (mtime, synced) {
            (Some(m), Some(s)) => m == s,
            (Some(m), None) => newest_unchanged.is_some_and(|n| m <= n),
            (None, _) => false,
        };
        if !unchanged || !e.file_type().is_ok_and(|t| t.is_file()) {
            out.push(Leftover { path: path.to_string_lossy().into_owned(), name, modified: mtime.map(|m| m as f64) });
        }
    }
    Ok(out)
}

/// Called at startup, before anything is shown.
pub fn sweep() {
    let _ = EDITS.sweep();
}

/// Called when the app exits.
pub fn close_all() {
    EDITS.close_all();
}

// ───────────────────────── commands ─────────────────────────

/// A fresh, private temp path for editing the remote file `name`.
#[tauri::command(async)]
pub fn edit_temp_file(name: String) -> Result<String, String> {
    EDITS.create(&name).map(|p| p.to_string_lossy().into_owned())
}

/// The server has the copy as it was saved at `mtime` (from `local_mtime`).
#[tauri::command(async)]
pub fn edit_temp_synced(path: String, mtime: f64) -> Result<(), String> {
    EDITS.synced(Path::new(&path), mtime as u64)
}

/// Ends an edit and removes its temp folder (refuses anything else). Returns what was kept
/// because its changes may not be on the server.
#[tauri::command(async)]
pub fn edit_temp_cleanup(path: String) -> Result<Vec<Leftover>, String> {
    EDITS.close(Path::new(&path))
}

/// Copies left behind by earlier runs whose changes may not be on the server.
#[tauri::command(async)]
pub fn edit_temp_leftovers() -> Result<Vec<Leftover>, String> {
    EDITS.sweep()
}

/// Deletes a copy listed by `edit_temp_leftovers` / `edit_temp_cleanup`.
#[tauri::command(async)]
pub fn edit_temp_discard(path: String) -> Result<(), String> {
    EDITS.discard(Path::new(&path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    /// An `Edits` in a folder of its own, removed at the end.
    struct Temp(Edits);
    impl Temp {
        fn new() -> Temp {
            Temp(Edits::at(std::env::temp_dir().join(format!("hiway-edits-test-{}", uuid::Uuid::new_v4()))))
        }
        /// Another process: the same folder, without the locks of this one.
        fn other(&self) -> Edits {
            Edits::at(self.0.root.clone())
        }
        /// An edit whose file has been downloaded.
        fn downloaded(&self, name: &str) -> PathBuf {
            let p = self.0.create(name).unwrap();
            std::fs::write(&p, b"from the server").unwrap();
            self.0.synced(&p, mtime_of(&p).unwrap()).unwrap();
            p
        }
        /// The process ends without cleaning up.
        fn crash(&self) {
            self.0.open.lock().unwrap().clear();
        }
        fn entries(&self) -> Vec<String> {
            let mut v: Vec<String> = std::fs::read_dir(&self.0.root)
                .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n != "lock").collect())
                .unwrap_or_default();
            v.sort();
            v
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            self.crash();
            let _ = std::fs::remove_dir_all(&self.0.root);
        }
    }

    fn save(p: &Path, text: &str, at: SystemTime) {
        std::fs::write(p, text).unwrap();
        OpenOptions::new().write(true).open(p).unwrap().set_modified(at).unwrap();
    }
    fn later(secs: u64) -> SystemTime {
        SystemTime::now() + Duration::from_secs(secs)
    }
    fn names(l: &[Leftover]) -> Vec<&str> {
        l.iter().map(|l| l.name.as_str()).collect()
    }

    #[test]
    fn a_closed_edit_leaves_nothing_behind() {
        let t = Temp::new();
        let p = t.downloaded("notes: v1.txt");
        assert_eq!(p.file_name().unwrap(), "notes_ v1.txt"); // sanitized like a download
        assert_eq!(t.0.close(&p).unwrap(), []);
        assert!(t.entries().is_empty(), "{:?}", t.entries());
        assert_eq!(t.0.close(&p).unwrap(), [], "already gone: fine");

        // a download that never finished
        let p = t.0.create("big.log").unwrap();
        std::fs::write(p.with_file_name(crate::sftp::part_name()), b"half").unwrap();
        assert_eq!(t.0.close(&p).unwrap(), []);
        assert!(t.entries().is_empty(), "{:?}", t.entries());
    }

    #[test]
    fn changes_the_server_does_not_have_are_kept() {
        let t = Temp::new();
        let p = t.downloaded("a.conf");
        save(&p, "edited", later(60));
        assert_eq!(names(&t.0.close(&p).unwrap()), ["a.conf"]);
        assert_eq!(std::fs::read(&p).unwrap(), b"edited");
        // still there, and still reported, at the next start; until the user deletes it
        assert_eq!(names(&t.other().sweep().unwrap()), ["a.conf"]);
        t.other().discard(&p).unwrap();
        assert!(t.entries().is_empty(), "{:?}", t.entries());

        // once uploaded there is nothing to keep, also if the upload ends after the edit does
        for upload_ends_late in [false, true] {
            let p = t.downloaded("b.conf");
            save(&p, "edited", later(60));
            let m = mtime_of(&p).unwrap();
            if upload_ends_late {
                assert_eq!(names(&t.0.close(&p).unwrap()), ["b.conf"]);
                t.0.synced(&p, m).unwrap();
                assert_eq!(t.other().sweep().unwrap(), []);
            } else {
                t.0.synced(&p, m).unwrap();
                assert_eq!(t.0.close(&p).unwrap(), []);
            }
            assert!(t.entries().is_empty(), "{:?}", t.entries());
        }
    }

    #[test]
    fn a_start_after_a_crash_removes_what_was_left() {
        let t = Temp::new();
        let (clean, edited) = (t.downloaded("clean.txt"), t.downloaded("edited.txt"));
        save(&edited, "edited", later(60));
        // something else saved into the same folder with the editor's "Save as"
        let copy = clean.with_file_name("copy.txt");
        save(&copy, "mine", later(90));
        let gone = t.downloaded("gone.txt");
        std::fs::remove_dir_all(gone.parent().unwrap()).unwrap();
        t.downloaded("only.txt");

        assert_eq!(t.other().sweep().unwrap(), [], "in use: not touched, not reported");
        assert_eq!(t.entries().len(), 7);
        t.crash();
        assert_eq!(names(&t.other().sweep().unwrap()), ["copy.txt", "edited.txt"], "newest first");
        assert_eq!(t.entries().len(), 4, "{:?}", t.entries());
        // deleting one takes only that one, and the folder once nothing is left worth keeping
        t.other().discard(&copy).unwrap();
        assert!(!clean.parent().unwrap().exists() && edited.exists());
    }

    #[test]
    fn quitting_ends_every_edit() {
        let t = Temp::new();
        let (_, b) = (t.downloaded("a"), t.downloaded("b"));
        save(&b, "edited", later(60));
        t.0.close_all();
        assert_eq!(t.entries().len(), 2, "only the edited one stays: {:?}", t.entries());
        assert_eq!(names(&t.other().sweep().unwrap()), ["b"]);
    }

    #[test]
    fn an_edit_open_elsewhere_cannot_be_deleted() {
        let t = Temp::new();
        let p = t.downloaded("a");
        assert!(t.other().discard(&p).unwrap_err().contains("still open"));
        assert!(p.exists());
        // closing the same path from another process does nothing either
        assert_eq!(t.other().close(&p).unwrap(), []);
        assert!(p.exists());
    }

    #[test]
    fn folders_of_earlier_versions_are_judged_by_their_times() {
        let t = Temp::new();
        let dir = t.0.root.join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.txt");
        save(&p, "x", SystemTime::now() - Duration::from_secs(3600)); // the server's time
        assert_eq!(t.0.sweep().unwrap(), []);
        assert!(p.exists(), "that version may still be running");
        assert!(!older_than(&dir, SURELY_LEFT_BEHIND));

        assert_eq!(unsaved(&dir, None).unwrap(), [], "not changed since it was downloaded");
        save(&p, "edited", later(60));
        assert_eq!(names(&unsaved(&dir, None).unwrap()), ["a.txt"]);
        assert_eq!(unsaved(&dir, mtime_of(&p)).unwrap(), []);
    }

    #[test]
    fn nothing_outside_its_own_folders_is_touched() {
        let t = Temp::new();
        let root = t.0.root.clone();
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.txt"), b"x").unwrap();
        std::fs::create_dir(root.join("not-a-uuid")).unwrap();
        assert_eq!(t.0.sweep().unwrap(), []);
        assert_eq!(t.entries(), ["a.txt", "not-a-uuid"]);

        let outside = std::env::temp_dir().join(format!("hiway-guard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();
        let f = outside.join("a.txt");
        std::fs::write(&f, b"x").unwrap();
        for bad in [&f, &root.join("a.txt")] {
            assert!(t.0.close(bad).is_err() && t.0.discard(bad).is_err() && t.0.synced(bad, 1).is_err());
            assert!(bad.exists());
        }
        assert!(t.0.create("..").is_err());
        // Lexical `..` must not pass for "a folder inside the root". Checked on the pure helper:
        // calling `close` with these would wipe the whole temp folder if it regressed.
        let id = uuid::Uuid::new_v4().to_string();
        assert_eq!(edit_dir_of(&root, &root.join(&id).join("a.txt")), Some(root.join(&id).as_path()));
        for bad in [
            root.join("..").join("x"),
            root.join(&id).join("..").join("x"),
            root.join(&id).join(".."),
            root.join("not-a-uuid").join("x"),
            root.join(&id).join("a").join("b"),
            root.join(&id),
            std::env::temp_dir().join(&id).join("x"),
        ] {
            assert!(edit_dir_of(&root, &bad).is_none(), "{} accepted", bad.display());
        }
        std::fs::remove_dir_all(&outside).unwrap();
    }
}
