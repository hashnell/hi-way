//! Saved sessions + folders, persisted at %APPDATA%\Hi-Way\sessions.json.
//! Secrets (password / key passphrase) are encrypted with Windows DPAPI (bound to the
//! current Windows user) and never sent back to the UI — the UI only sees hasPassword/hasPassphrase.

use std::path::PathBuf;
use std::sync::Mutex;

use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::forward::ForwardSpec;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub folder_id: Option<String>,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub username: String,
    /// "password" | "key" | "agent"
    pub auth: String,
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub jump_session_id: Option<String>,
    #[serde(default)]
    pub startup_command: Option<String>,
    #[serde(default)]
    pub forwards: Vec<ForwardSpec>,
    #[serde(default)]
    pub color_tag: Option<String>,
    #[serde(default)]
    pub term: Option<serde_json::Value>,
    #[serde(default)]
    pub save_password: bool,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
}

fn default_port() -> u16 {
    22
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Store {
    pub folders: Vec<Folder>,
    pub sessions: Vec<SessionProfile>,
}

/// On-disk session: profile + encrypted secrets.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    #[serde(flatten)]
    profile: SessionProfile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    password_enc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    passphrase_enc: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct StoreFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    folders: Vec<Folder>,
    #[serde(default)]
    sessions: Vec<StoredSession>,
}

static LOCK: Mutex<()> = Mutex::new(());

pub fn app_dir() -> Result<PathBuf, String> {
    let dir = dirs::config_dir()
        .ok_or("cannot locate the config directory")?
        .join("Hi-Way");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    Ok(dir)
}

fn store_path() -> Result<PathBuf, String> {
    Ok(app_dir()?.join("sessions.json"))
}

fn read_file() -> Result<StoreFile, String> {
    let path = store_path()?;
    match std::fs::read_to_string(&path) {
        Ok(text) if text.trim().is_empty() => Ok(StoreFile::default()),
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{} is corrupt: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(StoreFile::default()),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

fn write_file(f: &StoreFile) -> Result<(), String> {
    let path = store_path()?;
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(f).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("cannot replace {}: {e}", path.display()))
}

fn public_view(s: &StoredSession) -> SessionProfile {
    let mut p = s.profile.clone();
    p.has_password = s.password_enc.is_some();
    p.has_passphrase = s.passphrase_enc.is_some();
    p
}

/// Loads a saved session with its decrypted secrets (password, passphrase). Backend-only.
pub fn load_with_secrets(id: &str) -> Result<(SessionProfile, Option<String>, Option<String>), String> {
    let _g = LOCK.lock().unwrap();
    let f = read_file()?;
    let s = f
        .sessions
        .iter()
        .find(|s| s.profile.id == id)
        .ok_or_else(|| format!("saved session {id} not found"))?;
    let pw = s.password_enc.as_deref().map(unprotect).transpose()?;
    let pp = s.passphrase_enc.as_deref().map(unprotect).transpose()?;
    Ok((public_view(s), pw, pp))
}

#[tauri::command]
pub async fn store_load() -> Result<Store, String> {
    let _g = LOCK.lock().unwrap();
    let f = read_file()?;
    Ok(Store {
        folders: f.folders,
        sessions: f.sessions.iter().map(public_view).collect(),
    })
}

/// password/passphrase: None = keep existing, Some("") = clear, Some(x) = set (only when save_password).
#[tauri::command]
pub async fn store_upsert_session(
    mut session: SessionProfile,
    password: Option<String>,
    passphrase: Option<String>,
) -> Result<SessionProfile, String> {
    if session.id.trim().is_empty() {
        session.id = uuid::Uuid::new_v4().to_string();
    }
    let _g = LOCK.lock().unwrap();
    let mut f = read_file()?;
    let idx = f.sessions.iter().position(|s| s.profile.id == session.id);
    let (mut pw_enc, mut pp_enc) = idx
        .map(|i| (f.sessions[i].password_enc.clone(), f.sessions[i].passphrase_enc.clone()))
        .unwrap_or((None, None));

    if session.save_password {
        match password.as_deref() {
            None => {}
            Some("") => pw_enc = None,
            Some(p) => pw_enc = Some(protect(p)?),
        }
        match passphrase.as_deref() {
            None => {}
            Some("") => pp_enc = None,
            Some(p) => pp_enc = Some(protect(p)?),
        }
    } else {
        pw_enc = None;
        pp_enc = None;
    }

    let stored = StoredSession {
        profile: SessionProfile { has_password: false, has_passphrase: false, ..session },
        password_enc: pw_enc,
        passphrase_enc: pp_enc,
    };
    let view = public_view(&stored);
    match idx {
        Some(i) => f.sessions[i] = stored,
        None => f.sessions.push(stored),
    }
    write_file(&f)?;
    Ok(view)
}

#[tauri::command]
pub async fn store_delete_session(id: String) -> Result<(), String> {
    let _g = LOCK.lock().unwrap();
    let mut f = read_file()?;
    f.sessions.retain(|s| s.profile.id != id);
    // sessions that used it as a jump host fall back to direct connections
    for s in f.sessions.iter_mut() {
        if s.profile.jump_session_id.as_deref() == Some(id.as_str()) {
            s.profile.jump_session_id = None;
        }
    }
    write_file(&f)
}

#[tauri::command]
pub async fn store_set_folders(folders: Vec<Folder>) -> Result<(), String> {
    let _g = LOCK.lock().unwrap();
    let mut f = read_file()?;
    // sessions in folders that no longer exist move to the root
    for s in f.sessions.iter_mut() {
        if let Some(fid) = &s.profile.folder_id {
            if !folders.iter().any(|x| &x.id == fid) {
                s.profile.folder_id = None;
            }
        }
    }
    f.folders = folders;
    write_file(&f)
}

// ───────────────────────── secret protection ─────────────────────────

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

#[cfg(windows)]
fn protect(plain: &str) -> Result<String, String> {
    Ok(format!("dpapi:{}", B64.encode(dpapi::protect(plain.as_bytes())?)))
}

#[cfg(windows)]
fn unprotect(enc: &str) -> Result<String, String> {
    let data = enc.strip_prefix("dpapi:").ok_or("unknown secret format")?;
    let bytes = B64.decode(data).map_err(|e| e.to_string())?;
    let plain = dpapi::unprotect(&bytes)?;
    String::from_utf8(plain).map_err(|e| e.to_string())
}

// Non-Windows builds: no OS keystore wired up yet — store obfuscated only. (Hi-Way targets Windows first.)
#[cfg(not(windows))]
fn protect(plain: &str) -> Result<String, String> {
    Ok(format!("plain:{}", B64.encode(plain.as_bytes())))
}

#[cfg(not(windows))]
fn unprotect(enc: &str) -> Result<String, String> {
    let data = enc.strip_prefix("plain:").ok_or("unknown secret format")?;
    String::from_utf8(B64.decode(data).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    const ENTROPY: &[u8] = b"Hi-Way session secret v1";

    fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 }
    }

    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec() };
        unsafe { LocalFree(out.pbData as _) };
        v
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(data);
        let entropy = blob(ENTROPY);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                &entropy,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(format!("DPAPI encrypt failed: {}", std::io::Error::last_os_error()));
        }
        Ok(unsafe { take(out) })
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(data);
        let entropy = blob(ENTROPY);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                &entropy,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(format!(
                "DPAPI decrypt failed (saved by another Windows user?): {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(unsafe { take(out) })
    }
}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn dpapi_roundtrip() {
        let enc = super::protect("s3cret-ünïcode").unwrap();
        assert!(enc.starts_with("dpapi:"));
        assert_eq!(super::unprotect(&enc).unwrap(), "s3cret-ünïcode");
    }
}
