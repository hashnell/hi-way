//! The vault: everything Hi-Way remembers for the user — saved sessions with their passwords,
//! session folders, SFTP bookmarks, snippets and quick-connect history — in one encrypted file,
//! %APPDATA%\Hi-Way\vault.dat. Nothing of it is ever written to disk in plain text.
//!
//! The contents (JSON) are sealed with XChaCha20-Poly1305 under a random 256-bit data key.
//! The data key is stored wrapped:
//!   * "windows"  mode: DPAPI(data key) — opens by itself for this Windows user on this PC.
//!   * "password" mode: DPAPI(XChaCha20-Poly1305 under Argon2id(master password)) — needs this
//!     Windows user *and* the master password; a copied file is useless without both.
//! Setting, changing or removing the master password only re-wraps the data key.
//!
//! While unlocked, the decrypted contents and the data key stay in this process's memory only.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::Rng;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::store::{Folder, StoredSession};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
const FORMAT: &str = "hi-way-vault";
const VERSION: u32 = 1;
const AAD_DATA: &[u8] = b"hi-way-vault/1/data";
const AAD_KEY: &[u8] = b"hi-way-vault/1/key";
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 24;
const SALT_LEN: usize = 16;

/// Argon2id cost for new / changed master passwords (stored in the file, so it can be raised later).
/// 64 MiB, 3 passes: roughly half a second on a typical PC.
const KDF_M_KIB: u32 = 64 * 1024;
const KDF_T: u32 = 3;
const KDF_P: u32 = 1;
/// Upper bounds for KDF settings read from a vault file. They are not authenticated before
/// use, so an edited file could otherwise demand e.g. 4 TiB / a billion passes on unlock.
const KDF_M_KIB_MAX: u32 = 1024 * 1024;
const KDF_T_MAX: u32 = 64;
const KDF_P_MAX: u32 = 16;

const CONFLICT: &str = "Another Hi-Way window has changed the vault since this window opened it, so this change was \
     not saved (saving would undo the other window's changes). Close this window and start Hi-Way again.";

/// Lists the UI may keep in the vault (everything else is rejected).
const ITEM_KINDS: &[&str] = &["bookmarks", "snippets", "quickHistory"];

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Windows,
    Password,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Kdf {
    alg: String,
    m: u32,
    t: u32,
    p: u32,
    salt: String,
}

/// What is on disk. Only `mode` and the KDF parameters are readable without the key.
#[derive(Serialize, Deserialize)]
struct Envelope {
    format: String,
    version: u32,
    mode: Mode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kdf: Option<Kdf>,
    /// the wrapped data key (see the module docs), base64
    key: String,
    nonce: String,
    data: String,
}

/// The decrypted contents.
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct VaultData {
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub sessions: Vec<StoredSession>,
    #[serde(default)]
    pub items: BTreeMap<String, serde_json::Value>,
}

struct Open {
    mode: Mode,
    kdf: Option<Kdf>,
    wrapped_key: String,
    key: Zeroizing<[u8; KEY_LEN]>,
    data: VaultData,
    /// `nonce` of the file as this process last read or wrote it (None: no file yet). Every
    /// write uses a fresh random nonce, so another value on disk means another Hi-Way process
    /// wrote the vault meanwhile.
    disk_nonce: Option<String>,
}

static VAULT: Mutex<Option<Open>> = Mutex::new(None);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    /// "new" (no vault yet) | "locked" (needs the master password) | "unlocked"
    state: &'static str,
    mode: Option<Mode>,
}

// ───────────────────────── files ─────────────────────────

fn vault_path() -> Result<PathBuf, String> {
    Ok(crate::store::app_dir()?.join("vault.dat"))
}

fn read_envelope() -> Result<Option<Envelope>, String> {
    read_envelope_at(&vault_path()?)
}

fn read_envelope_at(path: &Path) -> Result<Option<Envelope>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let env: Envelope = serde_json::from_str(&text).map_err(|e| format!("{} is damaged: {e}", path.display()))?;
    if env.format != FORMAT || env.version != VERSION {
        return Err(format!("{} is not a vault this version of Hi-Way can open", path.display()));
    }
    Ok(Some(env))
}

/// Writes the vault; returns the new on-disk nonce for `Open::disk_nonce`.
fn write_vault(o: &Open, data: &VaultData) -> Result<String, String> {
    write_vault_at(&vault_path()?, o, data)
}

fn write_vault_at(path: &Path, o: &Open, data: &VaultData) -> Result<String, String> {
    // Each Hi-Way process holds its own copy. Writing over a vault another process wrote since
    // we read it would silently undo its changes — e.g. revert a master password it just set,
    // leaving the vault protected by the Windows account only. Refuse instead.
    let on_disk = read_envelope_at(path).ok().flatten().map(|e| e.nonce);
    if on_disk != o.disk_nonce {
        return Err(CONFLICT.into());
    }
    let plain = Zeroizing::new(serde_json::to_vec(data).map_err(|e| e.to_string())?);
    let (nonce, sealed) = seal(&o.key, &plain, AAD_DATA)?;
    let nonce = B64.encode(nonce);
    let env = Envelope {
        format: FORMAT.into(),
        version: VERSION,
        mode: o.mode,
        kdf: o.kdf.clone(),
        key: o.wrapped_key.clone(),
        nonce: nonce.clone(),
        data: B64.encode(sealed),
    };
    let tmp = path.with_extension("dat.tmp");
    let text = serde_json::to_string_pretty(&env).map_err(|e| e.to_string())?;
    // flushed to disk before the rename: otherwise a power cut right after it can leave an
    // empty vault.dat behind — every saved session and password gone
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()
    };
    write().map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("cannot replace {}: {e}", path.display()))?;
    Ok(nonce)
}

// ───────────────────────── crypto ─────────────────────────

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    rand::rng().fill_bytes(&mut b);
    b
}

fn cipher(key: &[u8; KEY_LEN]) -> XChaCha20Poly1305 {
    XChaCha20Poly1305::new_from_slice(key).expect("32-byte key")
}

fn seal(key: &[u8; KEY_LEN], msg: &[u8], aad: &[u8]) -> Result<([u8; NONCE_LEN], Vec<u8>), String> {
    let nonce = random::<NONCE_LEN>();
    let out = cipher(key)
        .encrypt(&XNonce::from(nonce), Payload { msg, aad })
        .map_err(|_| "encryption failed".to_string())?;
    Ok((nonce, out))
}

fn open_sealed(key: &[u8; KEY_LEN], nonce: &[u8], sealed: &[u8], aad: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let nonce: [u8; NONCE_LEN] = nonce.try_into().ok()?;
    cipher(key)
        .decrypt(&XNonce::from(nonce), Payload { msg: sealed, aad })
        .ok()
        .map(Zeroizing::new)
}

fn derive(password: &str, kdf: &Kdf) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    if kdf.alg != "argon2id" {
        return Err(format!("unsupported key derivation '{}'", kdf.alg));
    }
    if kdf.m > KDF_M_KIB_MAX || kdf.t > KDF_T_MAX || kdf.p > KDF_P_MAX {
        return Err("damaged vault: implausible key derivation settings".into());
    }
    let salt = B64.decode(&kdf.salt).map_err(|e| e.to_string())?;
    let params = Params::new(kdf.m, kdf.t, kdf.p, Some(KEY_LEN)).map_err(|e| e.to_string())?;
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), &salt, out.as_mut())
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn new_kdf() -> Kdf {
    Kdf { alg: "argon2id".into(), m: KDF_M_KIB, t: KDF_T, p: KDF_P, salt: B64.encode(random::<SALT_LEN>()) }
}

/// Wraps the data key for storage. `password` = None → Windows-account mode.
fn wrap_key(key: &[u8; KEY_LEN], password: Option<&str>) -> Result<(Mode, Option<Kdf>, String), String> {
    match password {
        None => Ok((Mode::Windows, None, B64.encode(dpapi::protect(key)?))),
        Some(pw) => {
            let kdf = new_kdf();
            let kek = derive(pw, &kdf)?;
            let (nonce, sealed) = seal(&kek, key, AAD_KEY)?;
            let inner = Zeroizing::new([nonce.as_slice(), &sealed].concat());
            Ok((Mode::Password, Some(kdf), B64.encode(dpapi::protect(&inner)?)))
        }
    }
}

/// Recovers the data key. Err("wrong master password") is the only error a user can fix by retrying.
fn unwrap_key(mode: Mode, kdf: Option<&Kdf>, wrapped: &str, password: Option<&str>) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    let outer = B64.decode(wrapped).map_err(|e| format!("damaged vault key: {e}"))?;
    let inner = Zeroizing::new(dpapi::unprotect(&outer)?);
    let key_bytes: Zeroizing<Vec<u8>> = match mode {
        Mode::Windows => inner,
        Mode::Password => {
            let kdf = kdf.ok_or("damaged vault: key derivation settings missing")?;
            let pw = password.ok_or("the master password is required")?;
            if inner.len() <= NONCE_LEN {
                return Err("damaged vault key".into());
            }
            let kek = derive(pw, kdf)?;
            open_sealed(&kek, &inner[..NONCE_LEN], &inner[NONCE_LEN..], AAD_KEY).ok_or("Wrong master password")?
        }
    };
    let key: [u8; KEY_LEN] = key_bytes.as_slice().try_into().map_err(|_| "damaged vault key".to_string())?;
    Ok(Zeroizing::new(key))
}

fn decrypt_data(key: &[u8; KEY_LEN], env: &Envelope) -> Result<VaultData, String> {
    let nonce = B64.decode(&env.nonce).map_err(|e| e.to_string())?;
    let sealed = B64.decode(&env.data).map_err(|e| e.to_string())?;
    let plain = open_sealed(key, &nonce, &sealed, AAD_DATA).ok_or("the vault is damaged (contents fail the integrity check)")?;
    serde_json::from_slice(&plain).map_err(|e| format!("the vault contents are damaged: {e}"))
}

fn open_envelope(env: Envelope, password: Option<&str>) -> Result<Open, String> {
    let key = unwrap_key(env.mode, env.kdf.as_ref(), &env.key, password)?;
    let data = decrypt_data(&key, &env)?;
    Ok(Open { mode: env.mode, kdf: env.kdf, wrapped_key: env.key, key, data, disk_nonce: Some(env.nonce) })
}

/// Runs Argon2 / DPAPI work off the async runtime threads.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ───────────────────────── access for other modules ─────────────────────────

const LOCKED: &str = "The vault is locked";

pub fn read<R>(f: impl FnOnce(&VaultData) -> R) -> Result<R, String> {
    let g = VAULT.lock().unwrap();
    let o = g.as_ref().ok_or(LOCKED)?;
    Ok(f(&o.data))
}

/// Applies a change and writes the vault; memory is only updated once the file is written.
pub fn update<R>(f: impl FnOnce(&mut VaultData) -> Result<R, String>) -> Result<R, String> {
    let mut g = VAULT.lock().unwrap();
    let o = g.as_mut().ok_or(LOCKED)?;
    let mut next = o.data.clone();
    let r = f(&mut next)?;
    let nonce = write_vault(o, &next)?;
    o.data = next;
    o.disk_nonce = Some(nonce);
    Ok(r)
}

// ───────────────────────── commands ─────────────────────────

/// Current state. A Windows-account vault is opened on the spot.
#[tauri::command]
pub async fn vault_status() -> Result<VaultStatus, String> {
    if let Some(o) = VAULT.lock().unwrap().as_ref() {
        return Ok(VaultStatus { state: "unlocked", mode: Some(o.mode) });
    }
    let Some(env) = read_envelope()? else {
        return Ok(VaultStatus { state: "new", mode: None });
    };
    if env.mode == Mode::Password {
        return Ok(VaultStatus { state: "locked", mode: Some(Mode::Password) });
    }
    let opened = blocking(move || open_envelope(env, None)).await?;
    let mut g = VAULT.lock().unwrap();
    let mode = opened.mode;
    g.get_or_insert(opened);
    Ok(VaultStatus { state: "unlocked", mode: Some(mode) })
}

/// Creates an empty vault. `password` = None → protected by the Windows account only.
#[tauri::command]
pub async fn vault_create(password: Option<String>) -> Result<VaultStatus, String> {
    let password = password.map(Zeroizing::new);
    if password.as_deref().is_some_and(|p| p.is_empty()) {
        return Err("The master password cannot be empty".into());
    }
    if VAULT.lock().unwrap().is_some() || read_envelope()?.is_some() {
        return Err("A vault already exists".into());
    }
    let opened = blocking(move || {
        let key = Zeroizing::new(random::<KEY_LEN>());
        let (mode, kdf, wrapped_key) = wrap_key(&key, password.as_deref().map(|s| s.as_str()))?;
        let mut o = Open { mode, kdf, wrapped_key, key, data: VaultData::default(), disk_nonce: None };
        o.disk_nonce = Some(write_vault(&o, &o.data)?);
        Ok(o)
    })
    .await?;
    let mode = opened.mode;
    *VAULT.lock().unwrap() = Some(opened);
    Ok(VaultStatus { state: "unlocked", mode: Some(mode) })
}

#[tauri::command]
pub async fn vault_unlock(password: String) -> Result<VaultStatus, String> {
    let password = Zeroizing::new(password);
    if let Some(o) = VAULT.lock().unwrap().as_ref() {
        return Ok(VaultStatus { state: "unlocked", mode: Some(o.mode) });
    }
    let env = read_envelope()?.ok_or("There is no vault to unlock")?;
    let opened = blocking(move || open_envelope(env, Some(password.as_str()))).await?;
    let mode = opened.mode;
    VAULT.lock().unwrap().get_or_insert(opened);
    Ok(VaultStatus { state: "unlocked", mode: Some(mode) })
}

/// Sets, changes (`new` = Some) or removes (`new` = None) the master password.
/// `current` must be the present master password when there is one.
#[tauri::command]
pub async fn vault_set_password(current: Option<String>, new: Option<String>) -> Result<VaultStatus, String> {
    let current = current.map(Zeroizing::new);
    let new = new.map(Zeroizing::new);
    if new.as_deref().is_some_and(|p| p.is_empty()) {
        return Err("The master password cannot be empty".into());
    }
    let (mode, kdf, wrapped, key) = {
        let g = VAULT.lock().unwrap();
        let o = g.as_ref().ok_or(LOCKED)?;
        (o.mode, o.kdf.clone(), o.wrapped_key.clone(), o.key.clone())
    };
    let (new_mode, new_kdf, new_wrapped) = blocking(move || {
        if mode == Mode::Password {
            // prove knowledge of the current password, not just access to an unlocked window
            let pw = current.as_deref().map(|s| s.as_str()).ok_or("Enter the current master password")?;
            let check = unwrap_key(mode, kdf.as_ref(), &wrapped, Some(pw)).map_err(|e| {
                if e == "Wrong master password" { "The current master password is wrong".to_string() } else { e }
            })?;
            if *check != *key {
                return Err("The current master password is wrong".into());
            }
        }
        wrap_key(&key, new.as_deref().map(|s| s.as_str()))
    })
    .await?;
    let mut g = VAULT.lock().unwrap();
    let o = g.as_mut().ok_or(LOCKED)?;
    let old = (o.mode, o.kdf.take(), std::mem::take(&mut o.wrapped_key));
    (o.mode, o.kdf, o.wrapped_key) = (new_mode, new_kdf, new_wrapped);
    match write_vault(o, &o.data) {
        Ok(nonce) => o.disk_nonce = Some(nonce),
        Err(e) => {
            (o.mode, o.kdf, o.wrapped_key) = old;
            return Err(e);
        }
    }
    Ok(VaultStatus { state: "unlocked", mode: Some(o.mode) })
}

/// Gives up on a vault that cannot be opened (forgotten master password, other Windows user,
/// damaged file): it is renamed aside — not deleted — and Hi-Way starts with a new, empty one.
#[tauri::command]
pub async fn vault_reset() -> Result<VaultStatus, String> {
    if VAULT.lock().unwrap().is_some() {
        return Err("The vault is open; there is nothing to reset".into());
    }
    let path = vault_path()?;
    if path.exists() {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let aside = path.with_file_name(format!("vault-unopened-{stamp}.dat"));
        std::fs::rename(&path, &aside).map_err(|e| format!("cannot move {} aside: {e}", path.display()))?;
    }
    Ok(VaultStatus { state: "new", mode: None })
}

#[tauri::command]
pub async fn vault_get_items(kind: String) -> Result<serde_json::Value, String> {
    check_kind(&kind)?;
    read(|d| d.items.get(&kind).cloned().unwrap_or(serde_json::Value::Array(vec![])))
}

#[tauri::command]
pub async fn vault_set_items(kind: String, items: serde_json::Value) -> Result<(), String> {
    check_kind(&kind)?;
    if !items.is_array() {
        return Err("expected a list".into());
    }
    update(|d| {
        d.items.insert(kind, items);
        Ok(())
    })
}

fn check_kind(kind: &str) -> Result<(), String> {
    if ITEM_KINDS.contains(&kind) { Ok(()) } else { Err(format!("unknown vault list '{kind}'")) }
}

// ───────────────────────── DPAPI ─────────────────────────

#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    const ENTROPY: &[u8] = b"Hi-Way vault key v1";

    fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 }
    }

    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec() };
        // wipe the OS-allocated copy before handing it back
        unsafe { std::ptr::write_bytes(out.pbData, 0, out.cbData as usize) };
        unsafe { LocalFree(out.pbData as _) };
        v
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(data);
        let entropy = blob(ENTROPY);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe {
            CryptProtectData(&input, std::ptr::null(), &entropy, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        if ok == 0 {
            return Err(format!("Windows could not encrypt the vault key: {}", std::io::Error::last_os_error()));
        }
        Ok(unsafe { take(out) })
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(data);
        let entropy = blob(ENTROPY);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe {
            CryptUnprotectData(&input, std::ptr::null_mut(), &entropy, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        if ok == 0 {
            return Err(format!(
                "Windows could not decrypt the vault key — was the vault made by another Windows user or on another PC? ({})",
                std::io::Error::last_os_error()
            ));
        }
        Ok(unsafe { take(out) })
    }
}

// Non-Windows builds have no OS keystore wired up yet: the data key is stored as is (the master
// password, if set, still protects it). Hi-Way targets Windows first.
#[cfg(not(windows))]
mod dpapi {
    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        Ok(data.to_vec())
    }
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        Ok(data.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cheap_kdf() -> Kdf {
        Kdf { alg: "argon2id".into(), m: 256, t: 1, p: 1, salt: B64.encode(random::<SALT_LEN>()) }
    }

    #[test]
    fn data_roundtrip_and_tamper_detection() {
        let key = random::<KEY_LEN>();
        let (nonce, mut sealed) = seal(&key, b"hello", AAD_DATA).unwrap();
        assert_eq!(open_sealed(&key, &nonce, &sealed, AAD_DATA).unwrap().as_slice(), b"hello");
        assert!(open_sealed(&key, &nonce, &sealed, AAD_KEY).is_none(), "wrong context must fail");
        sealed[0] ^= 1;
        assert!(open_sealed(&key, &nonce, &sealed, AAD_DATA).is_none(), "tampering must fail");
    }

    #[test]
    fn password_wrap_roundtrip() {
        let key = random::<KEY_LEN>();
        let kdf = cheap_kdf();
        let kek = derive("correct horse", &kdf).unwrap();
        let (nonce, sealed) = seal(&kek, &key, AAD_KEY).unwrap();
        let inner = [nonce.as_slice(), &sealed].concat();
        let wrapped = B64.encode(dpapi::protect(&inner).unwrap());
        let back = unwrap_key(Mode::Password, Some(&kdf), &wrapped, Some("correct horse")).unwrap();
        assert_eq!(*back, key);
        assert_eq!(unwrap_key(Mode::Password, Some(&kdf), &wrapped, Some("wrong")).unwrap_err(), "Wrong master password");
    }

    #[test]
    fn implausible_kdf_settings_are_refused_before_hashing() {
        // an edited vault must not make unlock allocate terabytes / run for hours
        for kdf in [
            Kdf { m: u32::MAX, ..cheap_kdf() },
            Kdf { t: 1_000_000, ..cheap_kdf() },
            Kdf { p: 1000, ..cheap_kdf() },
        ] {
            assert!(derive("pw", &kdf).unwrap_err().contains("implausible"));
        }
        assert!(derive("pw", &new_kdf()).is_ok(), "the default settings must stay within the bounds");
    }

    fn temp_open() -> Open {
        let key = Zeroizing::new(random::<KEY_LEN>());
        let (mode, kdf, wrapped_key) = wrap_key(&key, None).unwrap();
        Open { mode, kdf, wrapped_key, key, data: VaultData::default(), disk_nonce: None }
    }

    #[test]
    fn a_second_process_cannot_silently_overwrite_the_vault() {
        let path = std::env::temp_dir().join(format!("hiway-vault-test-{}.dat", uuid::Uuid::new_v4()));
        // window A creates the vault; window B opens it
        let mut a = temp_open();
        a.disk_nonce = Some(write_vault_at(&path, &a, &a.data).unwrap());
        let env = read_envelope_at(&path).unwrap().unwrap();
        let mut b = Open { disk_nonce: Some(env.nonce.clone()), ..temp_open() };
        b.key = a.key.clone();
        b.wrapped_key = a.wrapped_key.clone();

        // A saves: fine, and A keeps saving
        a.data.items.insert("snippets".into(), serde_json::json!(["from A"]));
        a.disk_nonce = Some(write_vault_at(&path, &a, &a.data).unwrap());
        a.disk_nonce = Some(write_vault_at(&path, &a, &a.data).unwrap());

        // B, still holding the old copy, must not clobber A's write
        assert_eq!(write_vault_at(&path, &b, &b.data).unwrap_err(), CONFLICT);
        let on_disk = decrypt_data(&a.key, &read_envelope_at(&path).unwrap().unwrap()).unwrap();
        assert_eq!(on_disk.items["snippets"], serde_json::json!(["from A"]));

        // creating over an existing file is a conflict too
        assert_eq!(write_vault_at(&path, &temp_open(), &VaultData::default()).unwrap_err(), CONFLICT);
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn windows_wrap_roundtrip() {
        let key = random::<KEY_LEN>();
        let (mode, kdf, wrapped) = wrap_key(&key, None).unwrap();
        assert_eq!(mode, Mode::Windows);
        assert!(kdf.is_none());
        assert_eq!(*unwrap_key(mode, None, &wrapped, None).unwrap(), key);
    }
}
