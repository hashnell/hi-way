//! The tabs that were open, so that the next start can bring them back (the UI decides what is in
//! here: state/restore.ts). They name servers, users and folders, so the file is sealed under the
//! vault's data key. It is a file of its own, `%APPDATA%\Hi-Way\tabs.dat`, because it changes all
//! the time: as part of the vault, every tab opened would rewrite the vault, and would make another
//! Hi-Way window refuse to save (see `CONFLICT` in vault.rs).

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::store::app_dir;
use crate::vault;

const AAD: &[u8] = b"hi-way/tabs/1";
/// Far more than any number of tabs needs.
const MAX: usize = 4 * 1024 * 1024;

/// Held by the Hi-Way window whose tabs these are, for as long as it runs. A second window neither
/// opens the same tabs again nor overwrites them with its own.
static OWNER: Mutex<Option<File>> = Mutex::new(None);

fn tabs_path() -> Result<PathBuf, String> {
    Ok(app_dir()?.join("tabs.dat"))
}

fn claim(owner: &mut Option<File>, lock: &Path) -> bool {
    if owner.is_none() {
        let f = OpenOptions::new().write(true).create(true).truncate(false).open(lock);
        *owner = f.ok().filter(|f| f.try_lock().is_ok());
    }
    owner.is_some()
}

fn load_at(path: &Path) -> Option<String> {
    let sealed = std::fs::read(path).ok()?;
    // sealed with an earlier data key (the master password was changed since): nothing to restore
    let plain = vault::open_beside(&sealed, AAD)?;
    String::from_utf8(plain.to_vec()).ok()
}

fn save_at(path: &Path, tabs: Option<&str>) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    let Some(tabs) = tabs else {
        return match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(fail(e)),
            _ => Ok(()),
        };
    };
    if tabs.len() > MAX {
        return Err("too many tabs to remember".into());
    }
    let sealed = vault::seal_beside(tabs.as_bytes(), AAD)?;
    let tmp = path.with_extension("dat.tmp");
    std::fs::write(&tmp, sealed).map_err(fail)?;
    std::fs::rename(&tmp, path).map_err(fail)
}

/// What `tabs_save` stored last, or None: nothing there, or the tabs belong to another Hi-Way
/// window that is still open.
#[tauri::command]
pub async fn tabs_load() -> Result<Option<String>, String> {
    if !claim(&mut OWNER.lock().unwrap(), &app_dir()?.join("tabs.lock")) {
        return Ok(None);
    }
    Ok(load_at(&tabs_path()?))
}

/// Stores the tabs; None forgets them. Does nothing in a second Hi-Way window.
#[tauri::command]
pub async fn tabs_save(tabs: Option<String>) -> Result<(), String> {
    // the lock on OWNER also keeps two saves from writing at once
    let owner = OWNER.lock().unwrap();
    if owner.is_none() {
        return Ok(());
    }
    save_at(&tabs_path()?, tabs.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_window_owns_the_tabs() {
        let lock = std::env::temp_dir().join(format!("hiway-tabs-{}", uuid::Uuid::new_v4()));
        let (mut first, mut second) = (None, None);
        assert!(claim(&mut first, &lock));
        assert!(claim(&mut first, &lock), "it stays the owner");
        assert!(!claim(&mut second, &lock), "two windows own the tabs");
        drop(first);
        assert!(claim(&mut second, &lock), "a window that is gone still owns the tabs");
        drop(second);
        let _ = std::fs::remove_file(&lock);
    }

    #[test]
    fn forgetting_what_was_never_saved_is_fine() {
        let path = std::env::temp_dir().join(format!("hiway-tabs-{}", uuid::Uuid::new_v4()));
        save_at(&path, None).unwrap();
        std::fs::write(&path, b"x").unwrap();
        save_at(&path, None).unwrap();
        assert!(!path.exists());
    }
}
