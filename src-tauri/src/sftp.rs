//! SFTP + local filesystem commands.
//! Contract: see ../../src/api.ts (FileEntry, TransferProgress, sftp_* / local_* / transfer_cancel).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use russh::ChannelMsg;
use russh_sftp::client::fs::File as RemoteFile;
use russh_sftp::client::{Config as SftpConfig, SftpSession};
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::state::{es, AppState, Conn};

pub mod archive;

/// Error string returned by transfers that were cancelled (api.ts relies on it).
const CANCELLED: &str = "CANCELLED";
/// Size of the buffer used to move data between the SFTP pipeline and the local file.
const CHUNK: usize = 1024 * 1024;
/// Minimum delay between two progress events.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
/// Number of concurrent stat requests when resolving symlinks in a listing.
const STAT_CONCURRENCY: usize = 64;

/// One open SFTP session.
struct SftpConn {
    conn_id: String,
    session: Arc<SftpSession>,
    /// the server's user / group names (None until the first listing reads them)
    names: Mutex<Option<Arc<IdNames>>>,
}

#[derive(Default)]
pub struct SftpState {
    /// sftp_id -> session
    sessions: Mutex<HashMap<String, Arc<SftpConn>>>,
    /// transfer_id (or the id of another cancellable operation) -> cancel flag
    transfers: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl SftpState {
    fn conn(&self, sftp_id: &str) -> Result<Arc<SftpConn>, String> {
        self.sessions
            .lock()
            .unwrap()
            .get(sftp_id)
            .cloned()
            .ok_or_else(|| format!("SFTP session {sftp_id} not found"))
    }
    fn get(&self, sftp_id: &str) -> Result<Arc<SftpSession>, String> {
        self.conn(sftp_id).map(|c| c.session.clone())
    }
}

/// Drop every SFTP session that belongs to a (disconnected) connection.
pub fn close_all_for_conn(st: &SftpState, conn_id: &str) {
    let removed: Vec<Arc<SftpSession>> = {
        let mut map = st.sessions.lock().unwrap();
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, c)| c.conn_id == conn_id)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter().filter_map(|id| map.remove(&id)).map(|c| c.session.clone()).collect()
    };
    if removed.is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        for s in removed {
            let _ = s.close().await;
        }
    });
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mtime: Option<u64>,
    pub permissions: String,
    /// owner / group name, or the numeric id when the name is not known
    pub owner: Option<String>,
    pub group: Option<String>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub transfer_id: String,
    pub bytes: u64,
    pub total: u64,
    pub current_file: String,
    pub done: bool,
}

// ───────────────────────── pure helpers ─────────────────────────

const S_IFMT: u32 = 0o170000;

/// Render unix mode bits as `ls -l` style string ("drwxr-xr-x"). `None` -> "".
fn perm_string(mode: Option<u32>) -> String {
    let Some(m) = mode else { return String::new() };
    let t = match m & S_IFMT {
        0o040000 => 'd',
        0o120000 => 'l',
        0o020000 => 'c',
        0o060000 => 'b',
        0o010000 => 'p',
        0o140000 => 's',
        _ => '-',
    };
    let bit = |mask: u32, c: char| if m & mask != 0 { c } else { '-' };
    let special = |exec: u32, special: u32, set: char, unset: char| match (m & exec != 0, m & special != 0) {
        (true, true) => set,
        (false, true) => unset,
        (true, false) => 'x',
        (false, false) => '-',
    };
    let mut s = String::with_capacity(10);
    s.push(t);
    s.push(bit(0o400, 'r'));
    s.push(bit(0o200, 'w'));
    s.push(special(0o100, 0o4000, 's', 'S'));
    s.push(bit(0o040, 'r'));
    s.push(bit(0o020, 'w'));
    s.push(special(0o010, 0o2000, 's', 'S'));
    s.push(bit(0o004, 'r'));
    s.push(bit(0o002, 'w'));
    s.push(special(0o001, 0o1000, 't', 'T'));
    s
}

fn mode_is_dir(mode: Option<u32>) -> bool {
    mode.is_some_and(|m| m & S_IFMT == 0o040000)
}

fn mode_is_symlink(mode: Option<u32>) -> bool {
    mode.is_some_and(|m| m & S_IFMT == 0o120000)
}

/// Join a POSIX directory path and a name.
fn join_posix(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// Windows device names: reserved with any extension ("CON.txt") in every directory.
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6",
    "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³", "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6",
    "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
];

/// Maximum directory depth of a recursive download (a malicious server can fake endless trees).
const MAX_DOWNLOAD_DEPTH: usize = 256;
/// Maximum number of files + folders in one recursive download. A server can also fake an
/// endlessly *wide* tree (e.g. claim every symlink is a directory); without a cap, planning it
/// would never finish and eat memory.
const MAX_DOWNLOAD_ENTRIES: usize = 1_000_000;

/// Invisible characters that reorder how a name is *displayed*: with U+202E (RIGHT-TO-LEFT
/// OVERRIDE), `invoice\u{202E}fdp.exe` shows as `invoiceexe.pdf` in Explorer. A server must not
/// be able to plant a disguised executable in the download folder.
fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// Turns a file name sent by the SFTP server into exactly one harmless local path component.
///
/// The name comes from the (possibly malicious or compromised) server. Joined onto a local
/// path unchecked, names like `..\..\AppData\…\Startup\x.cmd`, `C:\x`, `\\host\share\x` or
/// `file:stream` would escape the download folder (arbitrary file write → code execution).
/// Characters Windows does not allow are replaced with `_` (as WinSCP / FileZilla do), so
/// ordinary Linux names like `backup 10:30.tar` still download. Names that can never be a
/// legitimate single POSIX file name are refused outright.
/// Keep in sync with `safeLocalName` in src/sftp/paths.ts.
pub(crate) fn safe_local_name(name: &str) -> Result<String, String> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(format!("the server sent an unsafe file name {name:?} — transfer refused"));
    }
    let mut out: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() || is_bidi_control(c) => '_',
            c => c,
        })
        .collect();
    // Windows silently drops trailing dots and spaces ("x." is "x", "..." is "").
    let keep = out.trim_end_matches(['.', ' ']).len();
    let dropped = out.len() - keep; // '.' and ' ' are one byte each
    out.truncate(keep);
    out.extend(std::iter::repeat_n('_', dropped));
    let stem = out.split('.').next().unwrap_or("").trim_end_matches(' ');
    if RESERVED_NAMES.iter().any(|r| r.eq_ignore_ascii_case(stem)) {
        out.insert(0, '_');
    }
    // Belt and braces: the result must be one plain component on this platform.
    let mut comps = Path::new(&out).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(c)), None) if c == std::ffi::OsStr::new(&out) => Ok(out),
        _ => Err(format!("the server sent an unsafe file name {name:?} — transfer refused")),
    }
}

/// Validates the local destination the UI asked to download to: an absolute path without
/// `..` whose last component is already a safe name (see `safe_local_name`).
fn check_local_target(p: &Path) -> Result<(), String> {
    let bad = || format!("unsafe local destination {}", p.display());
    if !p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(bad());
    }
    let name = p.file_name().and_then(|n| n.to_str()).ok_or_else(bad)?;
    if safe_local_name(name).map_err(|_| bad())? != name {
        return Err(bad());
    }
    Ok(())
}

/// Last path component of a POSIX path (for progress display).
fn posix_basename(p: &str) -> &str {
    let t = p.trim_end_matches('/');
    t.rsplit('/').next().unwrap_or(t)
}

/// Directories first, then by name (case-insensitive, ties broken case-sensitively).
fn sort_entries(v: &mut [FileEntry]) {
    v.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

// ───────────────────────── owner / group names ─────────────────────────
//
// SFTP v3 attributes carry only numeric uid / gid. The names `ls -l` shows are in the READDIR
// "longname", which russh-sftp's SftpSession drops, so they are looked up in the server's own
// /etc/passwd and /etc/group (world-readable on every Unix), read over SFTP. Accounts that live
// elsewhere (LDAP, …) or a chrooted server without /etc show as numbers.

/// uid → user name and gid → group name of one server.
#[derive(Default, Debug)]
struct IdNames {
    users: BTreeMap<u32, String>,
    groups: BTreeMap<u32, String>,
}

/// Larger "passwd" / "group" files are ignored (the server could send an endless one).
const MAX_ID_FILE: u64 = 4 * 1024 * 1024;
/// Reading the names must not hold up the first listing for long.
const ID_FILES_TIMEOUT: Duration = Duration::from_secs(10);

/// A user or group name as the server's files hold it, if it is a plausible one to show.
fn plausible_name(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 64
        && !n.starts_with(['+', '-', '#'])
        && n.chars().all(|c| !c.is_control() && !c.is_whitespace() && !is_bidi_control(c))
}

/// Parses `name:password:id:…` lines (/etc/passwd and /etc/group). The first name of an id wins,
/// as with getpwuid().
fn parse_id_file(text: &str) -> BTreeMap<u32, String> {
    let mut map = BTreeMap::new();
    for line in text.lines().take(200_000) {
        let mut f = line.split(':');
        let (Some(name), Some(_), Some(id)) = (f.next(), f.next(), f.next()) else { continue };
        let Ok(id) = id.trim().parse::<u32>() else { continue };
        if plausible_name(name) {
            map.entry(id).or_insert_with(|| name.to_string());
        }
    }
    map
}

/// Reads a small remote file whole; None if it can't be read or is over MAX_ID_FILE.
async fn read_small(s: &SftpSession, path: &str) -> Option<Vec<u8>> {
    let mut f = s.open(path.to_string()).await.ok()?;
    let mut buf = Vec::new();
    let res = (&mut f).take(MAX_ID_FILE + 1).read_to_end(&mut buf).await;
    let _ = f.close().await;
    (res.is_ok() && buf.len() as u64 <= MAX_ID_FILE).then_some(buf)
}

impl SftpConn {
    /// The server's user / group names: read once per session, or again with `reload`.
    async fn names(&self, reload: bool) -> Arc<IdNames> {
        if !reload {
            if let Some(n) = self.names.lock().unwrap().clone() {
                return n;
            }
        }
        let s = &self.session;
        let read = async { tokio::join!(read_small(s, "/etc/passwd"), read_small(s, "/etc/group")) };
        let (passwd, group) = tokio::time::timeout(ID_FILES_TIMEOUT, read).await.unwrap_or((None, None));
        let parse = |b: Option<Vec<u8>>| b.map(|b| parse_id_file(&String::from_utf8_lossy(&b))).unwrap_or_default();
        let n = Arc::new(IdNames { users: parse(passwd), groups: parse(group) });
        *self.names.lock().unwrap() = Some(n.clone());
        n
    }
}

fn owner_of(attrs: &FileAttributes, names: &IdNames) -> (Option<String>, Option<String>) {
    let name = |id: Option<u32>, map: &BTreeMap<u32, String>, given: &Option<String>| {
        id.and_then(|i| map.get(&i).cloned())
            .or_else(|| given.clone().filter(|s| plausible_name(s)))
            .or_else(|| id.map(|i| i.to_string()))
    };
    (name(attrs.uid, &names.users, &attrs.user), name(attrs.gid, &names.groups, &attrs.group))
}

/// A listing / stat entry from SFTP attributes.
fn entry_from(path: String, name: String, attrs: &FileAttributes, names: &IdNames) -> FileEntry {
    let (owner, group) = owner_of(attrs, names);
    FileEntry {
        path,
        name,
        is_dir: mode_is_dir(attrs.permissions),
        is_symlink: mode_is_symlink(attrs.permissions),
        size: attrs.size.unwrap_or(0),
        mtime: attrs.mtime.map(u64::from),
        permissions: perm_string(attrs.permissions),
        owner,
        group,
        uid: attrs.uid,
        gid: attrs.gid,
    }
}

// ───────────────────────── timestamps ─────────────────────────

/// Access / modification time (unix seconds) carried over by a transfer. SFTP v3 knows no
/// other times (no creation time), so these two are all a transfer can keep.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
struct Times {
    atime: Option<u64>,
    mtime: Option<u64>,
}

impl Times {
    fn of_remote(a: &FileAttributes) -> Self {
        Self { atime: a.atime.map(u64::from), mtime: a.mtime.map(u64::from) }
    }
    fn of_local(m: &std::fs::Metadata) -> Self {
        Self { atime: unix_secs(m.accessed()), mtime: unix_secs(m.modified()) }
    }
    /// Attributes that set these times on the server. SFTP v3 sends both together (russh-sftp
    /// would send 0 for a missing one): no access time → the modification time stands in.
    fn remote_attrs(self) -> Option<FileAttributes> {
        let m = u32::try_from(self.mtime?).ok()?;
        let a = self.atime.and_then(|a| u32::try_from(a).ok()).unwrap_or(m);
        Some(FileAttributes { atime: Some(a), mtime: Some(m), ..FileAttributes::empty() })
    }
}

/// Sets a local file's or folder's times (best effort, after it has been written and closed).
fn set_local_times_blocking(path: &Path, t: Times) -> std::io::Result<()> {
    let Some(m) = t.mtime else { return Ok(()) };
    let at = |s: u64| UNIX_EPOCH + Duration::from_secs(s);
    let times = std::fs::FileTimes::new().set_modified(at(m)).set_accessed(at(t.atime.unwrap_or(m)));
    let mut o = std::fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_WRITE_ATTRIBUTES is all SetFileTime needs; FILE_FLAG_BACKUP_SEMANTICS opens folders too
        o.access_mode(0x0100).custom_flags(0x0200_0000);
    }
    #[cfg(not(windows))]
    o.read(true);
    o.open(path)?.set_times(times)
}

async fn set_local_times(path: &Path, t: Times) {
    let p = path.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || set_local_times_blocking(&p, t)).await;
}

/// Sets a remote file's or folder's times (best effort: e.g. a file owned by someone else).
async fn set_remote_times(s: &SftpSession, path: &str, t: Times) {
    if let Some(a) = t.remote_attrs() {
        let _ = s.set_metadata(path.to_string(), a).await;
    }
}

// ───────────────────────── SFTP session commands ─────────────────────────

#[tauri::command]
pub async fn sftp_open(app: State<'_, AppState>, st: State<'_, SftpState>, conn_id: String) -> Result<String, String> {
    let conn = app.conn(&conn_id)?;
    let ch = conn.handle.channel_open_session().await.map_err(es)?;
    ch.request_subsystem(true, "sftp").await.map_err(es)?;
    let cfg = SftpConfig {
        // russh-sftp pipelines File I/O: it keeps this many READ (up to ~255 KiB each) / WRITE
        // (32 KiB each, the size every server accepts) requests in flight per open file.
        // ~3 MiB of reads / 2 MiB of writes in flight is enough to fill the SSH channel window
        // (2 MiB by default). The timeout runs from when a request is sent until its reply, so
        // queued read replies on a slow link need headroom: 3 MiB / 90 s ≈ 34 KiB/s minimum.
        max_concurrent_reads: 12,
        max_concurrent_writes: 64,
        request_timeout_secs: 90,
        ..SftpConfig::default()
    };
    let session = SftpSession::new_with_config(ch.into_stream(), cfg)
        .await
        .map_err(|e| format!("SFTP subsystem unavailable: {e}"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let c = SftpConn { conn_id, session: Arc::new(session), names: Mutex::new(None) };
    st.sessions.lock().unwrap().insert(id.clone(), Arc::new(c));
    Ok(id)
}

#[tauri::command]
pub async fn sftp_close(st: State<'_, SftpState>, sftp_id: String) -> Result<(), String> {
    let c = st.sessions.lock().unwrap().remove(&sftp_id);
    if let Some(c) = c {
        let _ = c.session.close().await;
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_home(st: State<'_, SftpState>, sftp_id: String) -> Result<String, String> {
    let s = st.get(&sftp_id)?;
    s.canonicalize(".").await.map_err(es)
}

#[tauri::command]
pub async fn sftp_list(st: State<'_, SftpState>, sftp_id: String, path: String) -> Result<Vec<FileEntry>, String> {
    let c = st.conn(&sftp_id)?;
    let s = c.session.clone();
    let (dir, names) = tokio::join!(s.read_dir(path.clone()), c.names(false));
    let dir = dir.map_err(es)?;

    let mut out = Vec::new();
    let mut links: Vec<usize> = Vec::new();
    for e in dir {
        let name = e.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let entry = entry_from(join_posix(&path, &name), name, &e.metadata(), &names);
        if entry.is_symlink {
            links.push(out.len());
        }
        out.push(entry);
    }

    // Resolve symlink targets (stat follows links) so the UI can enter symlinked dirs.
    for batch in links.chunks(STAT_CONCURRENCY) {
        let mut set = tokio::task::JoinSet::new();
        for &i in batch {
            let s = s.clone();
            let p = out[i].path.clone();
            set.spawn(async move { (i, s.metadata(p).await) });
        }
        while let Some(r) = set.join_next().await {
            if let Ok((i, Ok(target))) = r {
                if mode_is_dir(target.permissions) {
                    out[i].is_dir = true;
                } else if let Some(sz) = target.size {
                    out[i].size = sz;
                }
            }
            // broken links / permission errors: leave as a plain symlink entry
        }
    }

    sort_entries(&mut out);
    Ok(out)
}

#[tauri::command]
pub async fn sftp_mkdir(st: State<'_, SftpState>, sftp_id: String, path: String) -> Result<(), String> {
    st.get(&sftp_id)?.create_dir(path).await.map_err(es)
}

/// Makes a new, empty file. One that is there already stays as it is.
#[tauri::command]
pub async fn sftp_create_file(st: State<'_, SftpState>, sftp_id: String, path: String) -> Result<(), String> {
    create_empty(&*st.get(&sftp_id)?, &path).await
}

async fn create_empty(s: &SftpSession, path: &str) -> Result<(), String> {
    // EXCLUDE is what keeps an existing file, also one that appears just now; servers only say
    // "failure" then, so look for the reason
    let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
    match s.open_with_flags(path.to_string(), flags).await {
        Ok(f) => f.close().await.map_err(es),
        Err(_) if s.symlink_metadata(path.to_string()).await.is_ok() => Err(format!("{} already exists", posix_basename(path))),
        Err(e) => Err(es(e)),
    }
}

fn remove_tree<'a>(s: &'a SftpSession, path: String) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        let attrs = s.symlink_metadata(path.clone()).await.map_err(es)?;
        if mode_is_dir(attrs.permissions) {
            let entries: Vec<(String, bool)> = s
                .read_dir(path.clone())
                .await
                .map_err(es)?
                .map(|e| (e.path(), mode_is_dir(e.metadata().permissions)))
                .collect();
            for (child, is_dir) in entries {
                if is_dir {
                    remove_tree(s, child).await?;
                } else {
                    s.remove_file(child.clone()).await.map_err(|e| format!("{child}: {e}"))?;
                }
            }
            s.remove_dir(path.clone()).await.map_err(|e| format!("{path}: {e}"))
        } else {
            s.remove_file(path.clone()).await.map_err(|e| format!("{path}: {e}"))
        }
    })
}

#[tauri::command]
pub async fn sftp_remove(st: State<'_, SftpState>, sftp_id: String, path: String, recursive: bool) -> Result<(), String> {
    let s = st.get(&sftp_id)?;
    if recursive {
        return remove_tree(&s, path).await;
    }
    let attrs = s.symlink_metadata(path.clone()).await.map_err(es)?;
    if mode_is_dir(attrs.permissions) {
        s.remove_dir(path).await.map_err(es)
    } else {
        s.remove_file(path).await.map_err(es)
    }
}

#[tauri::command]
pub async fn sftp_rename(st: State<'_, SftpState>, sftp_id: String, from: String, to: String) -> Result<(), String> {
    st.get(&sftp_id)?.rename(from, to).await.map_err(es)
}

#[tauri::command]
pub async fn sftp_chmod(st: State<'_, SftpState>, sftp_id: String, path: String, mode: u32) -> Result<(), String> {
    let attrs = FileAttributes { permissions: Some(mode & 0o7777), ..FileAttributes::empty() };
    st.get(&sftp_id)?.set_metadata(path, attrs).await.map_err(es)
}

// ───────────────────────── properties (Alt+Enter) ─────────────────────────

/// Most items the Properties dialog handles at once.
const MAX_SELECTION: usize = 100_000;

/// The attributes a chmod / chown of `p` acts on: a symlink's target's (the server follows
/// links), the link's own when it is broken. The bool says whether `p` is a symlink.
async fn stat_one(s: &SftpSession, p: &str) -> Result<(FileAttributes, bool), String> {
    let own = s.symlink_metadata(p.to_string()).await.map_err(|e| format!("{p}: {e}"))?;
    if !mode_is_symlink(own.permissions) {
        return Ok((own, false));
    }
    Ok((s.metadata(p.to_string()).await.unwrap_or(own), true))
}

/// Fresh attributes of `paths` for the Properties dialog (symlinks: their target's, see stat_one).
#[tauri::command]
pub async fn sftp_stat(st: State<'_, SftpState>, sftp_id: String, paths: Vec<String>) -> Result<Vec<FileEntry>, String> {
    if paths.len() > MAX_SELECTION {
        return Err(format!("more than {MAX_SELECTION} items selected"));
    }
    let c = st.conn(&sftp_id)?;
    let names = c.names(false).await;
    let mut out: Vec<Option<FileEntry>> = vec![None; paths.len()];
    for (b, batch) in paths.chunks(STAT_CONCURRENCY).enumerate() {
        let mut set = tokio::task::JoinSet::new();
        for (j, p) in batch.iter().enumerate() {
            let (s, p) = (c.session.clone(), p.clone());
            set.spawn(async move { (b * STAT_CONCURRENCY + j, stat_one(&s, &p).await) });
        }
        while let Some(r) = set.join_next().await {
            let (i, r) = r.map_err(es)?;
            let (attrs, link) = r?;
            let p = &paths[i];
            let name = match posix_basename(p) {
                "" => p.clone(),
                n => n.to_string(),
            };
            let mut e = entry_from(p.clone(), name, &attrs, &names);
            e.is_symlink = link;
            out[i] = Some(e);
        }
    }
    Ok(out.into_iter().flatten().collect())
}

/// Where a symlink points (as stored in the link).
#[tauri::command]
pub async fn sftp_readlink(st: State<'_, SftpState>, sftp_id: String, path: String) -> Result<String, String> {
    st.get(&sftp_id)?.read_link(path).await.map_err(es)
}

#[derive(Serialize, Debug)]
pub struct IdName {
    id: u32,
    name: String,
}

#[derive(Serialize, Debug)]
pub struct UsersGroups {
    users: Vec<IdName>,
    groups: Vec<IdName>,
}

/// The server's users and groups (from /etc/passwd and /etc/group, read again).
#[tauri::command]
pub async fn sftp_users_groups(st: State<'_, SftpState>, sftp_id: String) -> Result<UsersGroups, String> {
    let n = st.conn(&sftp_id)?.names(true).await;
    let list = |m: &BTreeMap<u32, String>| m.iter().map(|(&id, name)| IdName { id, name: name.clone() }).collect();
    Ok(UsersGroups { users: list(&n.users), groups: list(&n.groups) })
}

/// What the Properties dialog changes. Permission bits in neither mask stay as they are on
/// each item; no uid / gid = the owner / group stays.
#[derive(Deserialize, Clone, Copy, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PropChange {
    set_mode: u32,
    clear_mode: u32,
    uid: Option<u32>,
    gid: Option<u32>,
    /// also everything inside the selected folders (symlinks inside are never followed)
    recursive: bool,
    /// folders also get x for each class (owner / group / others) that can read them
    add_x_to_dirs: bool,
}

impl PropChange {
    fn touches_mode(&self, is_dir: bool) -> bool {
        (self.set_mode | self.clear_mode) != 0 || (is_dir && self.add_x_to_dirs)
    }
    /// The permission bits an item that has `old` gets.
    fn mode_for(&self, old: u32, is_dir: bool) -> u32 {
        let mut m = (old & 0o7777 & !self.clear_mode) | self.set_mode;
        if is_dir && self.add_x_to_dirs {
            for (r, x) in [(0o400, 0o100), (0o040, 0o010), (0o004, 0o001)] {
                if m & r != 0 {
                    m |= x;
                }
            }
        }
        m
    }
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PropResult {
    /// items whose owner, group or permissions changed
    changed: u64,
    failed: u64,
    /// the first few failures
    errors: Vec<String>,
}

const MAX_REPORTED_ERRORS: usize = 20;

/// Applies `ch` to one item that has `attrs`. Ok(true) = something changed.
async fn apply_props(s: Arc<SftpSession>, path: String, attrs: FileAttributes, is_dir: bool, ch: PropChange) -> Result<bool, String> {
    let fail = |e: russh_sftp::client::error::Error| format!("{path}: {e}");
    let mut chowned = false;
    // owner / group first: a chown by a non-root user can clear set-user/group-ID, which the
    // permissions below then put back
    if ch.uid.is_some() || ch.gid.is_some() {
        let (Some(ou), Some(og)) = (attrs.uid, attrs.gid) else {
            return Err(format!("{path}: the server did not report its owner"));
        };
        let (nu, ng) = (ch.uid.unwrap_or(ou), ch.gid.unwrap_or(og));
        if (nu, ng) != (ou, og) {
            // SFTP v3 sets uid and gid together: always send both (russh-sftp sends 0 for a missing one)
            let a = FileAttributes { uid: Some(nu), gid: Some(ng), ..FileAttributes::empty() };
            s.set_metadata(path.clone(), a).await.map_err(fail)?;
            chowned = true;
        }
    }
    let mut chmodded = false;
    if ch.touches_mode(is_dir) {
        let Some(old) = attrs.permissions else {
            return Err(format!("{path}: the server did not report its permissions"));
        };
        let new = ch.mode_for(old, is_dir);
        if new != old & 0o7777 || (chowned && old & 0o6000 != 0) {
            let a = FileAttributes { permissions: Some(new), ..FileAttributes::empty() };
            s.set_metadata(path.clone(), a).await.map_err(fail)?;
            chmodded = true;
        }
    }
    Ok(chowned || chmodded)
}

/// Bookkeeping of one sftp_set_props run.
struct PropRun<'a> {
    s: Arc<SftpSession>,
    ch: PropChange,
    guard: &'a TransferGuard<'a>,
    res: PropResult,
    done: u64,
    progress: Channel<u64>,
    last: Instant,
}

impl PropRun<'_> {
    fn record(&mut self, r: Result<bool, String>) {
        self.done += 1;
        match r {
            Ok(true) => self.res.changed += 1,
            Ok(false) => {}
            Err(e) => {
                self.res.failed += 1;
                if self.res.errors.len() < MAX_REPORTED_ERRORS {
                    self.res.errors.push(e);
                }
            }
        }
        if self.last.elapsed() >= PROGRESS_INTERVAL {
            self.last = Instant::now();
            let _ = self.progress.send(self.done);
        }
    }

    async fn apply(&mut self, path: &str, attrs: &FileAttributes, is_dir: bool) {
        let r = apply_props(self.s.clone(), path.to_string(), attrs.clone(), is_dir, self.ch).await;
        self.record(r);
    }

    /// Applies the change to many files at once (one round trip each, pipelined).
    async fn apply_files(&mut self, files: Vec<(String, FileAttributes)>) -> Result<(), String> {
        for batch in files.chunks(STAT_CONCURRENCY) {
            if self.guard.cancelled() {
                return Err(CANCELLED.into());
            }
            let mut set = tokio::task::JoinSet::new();
            for (p, a) in batch {
                set.spawn(apply_props(self.s.clone(), p.clone(), a.clone(), false, self.ch));
            }
            while let Some(r) = set.join_next().await {
                self.record(r.map_err(es)?);
            }
        }
        Ok(())
    }

    /// The folder `root` and everything below it. A folder is changed after its contents (so
    /// taking away read / search rights doesn't stop the walk), unless it can't be listed as
    /// it is: then first, in case the change is what grants the access.
    async fn tree(&mut self, root: &str, root_attrs: &FileAttributes) -> Result<(), String> {
        enum Step {
            Enter(String, FileAttributes, usize),
            Leave(String, FileAttributes),
        }
        let mut stack = vec![Step::Enter(root.to_string(), root_attrs.clone(), 0)];
        let mut seen = 0usize;
        while let Some(step) = stack.pop() {
            if self.guard.cancelled() {
                return Err(CANCELLED.into());
            }
            let (dir, attrs, depth) = match step {
                Step::Leave(dir, attrs) => {
                    self.apply(&dir, &attrs, true).await;
                    continue;
                }
                Step::Enter(dir, attrs, depth) => (dir, attrs, depth),
            };
            if depth > MAX_DOWNLOAD_DEPTH {
                return Err(format!("{dir}: the folder tree is deeper than {MAX_DOWNLOAD_DEPTH} levels"));
            }
            let list = match self.s.read_dir(dir.clone()).await {
                Ok(l) => {
                    stack.push(Step::Leave(dir.clone(), attrs));
                    l
                }
                Err(first) => {
                    self.apply(&dir, &attrs, true).await;
                    match self.s.read_dir(dir.clone()).await {
                        Ok(l) => l,
                        Err(_) => {
                            self.record(Err(format!("{dir}: could not list its contents: {first}")));
                            continue;
                        }
                    }
                }
            };
            let mut files = Vec::new();
            for e in list {
                let name = e.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                seen += 1;
                if seen > MAX_DOWNLOAD_ENTRIES {
                    return Err(format!("{root}: more than {MAX_DOWNLOAD_ENTRIES} files and folders"));
                }
                let a = e.metadata();
                let p = join_posix(&dir, &name);
                if mode_is_symlink(a.permissions) {
                    continue; // a change to a link would land on its target, wherever that is
                } else if mode_is_dir(a.permissions) {
                    stack.push(Step::Enter(p, a, depth + 1));
                } else {
                    files.push((p, a));
                }
            }
            self.apply_files(files).await?;
        }
        Ok(())
    }
}

/// Changes owner, group and / or permissions of `paths` (and, if asked, of everything inside
/// the folders among them). Failures are collected, not fatal; `op_id` cancels (transfer_cancel).
#[tauri::command]
pub async fn sftp_set_props(
    st: State<'_, SftpState>,
    sftp_id: String,
    paths: Vec<String>,
    change: PropChange,
    op_id: String,
    on_progress: Channel<u64>,
) -> Result<PropResult, String> {
    if paths.len() > MAX_SELECTION {
        return Err(format!("more than {MAX_SELECTION} items selected"));
    }
    if change.set_mode & change.clear_mode != 0 || (change.set_mode | change.clear_mode) & !0o7777 != 0 {
        return Err("invalid permission change".into());
    }
    let s = st.get(&sftp_id)?;
    let guard = TransferGuard::new(&st, &op_id);
    let mut run = PropRun { s: s.clone(), ch: change, guard: &guard, res: PropResult::default(), done: 0, progress: on_progress, last: Instant::now() };
    for p in &paths {
        if guard.cancelled() {
            return Err(CANCELLED.into());
        }
        let (attrs, link) = match stat_one(&s, p).await {
            Ok(x) => x,
            Err(e) => {
                run.record(Err(e));
                continue;
            }
        };
        let is_dir = mode_is_dir(attrs.permissions);
        // a selected symlink's target is changed, but never walked into
        if change.recursive && is_dir && !link {
            run.tree(p, &attrs).await?;
        } else {
            run.apply(p, &attrs, is_dir).await;
        }
    }
    let _ = run.progress.send(run.done);
    Ok(run.res)
}

#[derive(Serialize, Default, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DirSize {
    bytes: u64,
    files: u64,
    /// folders inside the selection (the selected ones not counted)
    dirs: u64,
    /// folders that could not be listed
    unreadable: u64,
}

/// Total size of `paths`, folders included (Properties → Calculate). Symlinks inside folders
/// count as themselves and are never followed. `op_id` cancels (transfer_cancel).
#[tauri::command]
pub async fn sftp_dir_size(
    st: State<'_, SftpState>,
    sftp_id: String,
    paths: Vec<String>,
    op_id: String,
    on_progress: Channel<DirSize>,
) -> Result<DirSize, String> {
    const PARALLEL_DIRS: usize = 16;
    let s = st.get(&sftp_id)?;
    let guard = TransferGuard::new(&st, &op_id);
    let mut t = DirSize::default();
    let mut stack: Vec<(String, usize)> = Vec::new();
    for p in &paths {
        let (a, _) = stat_one(&s, p).await?;
        if mode_is_dir(a.permissions) {
            stack.push((p.clone(), 0));
        } else {
            t.files += 1;
            t.bytes += a.size.unwrap_or(0);
        }
    }
    let mut last = Instant::now();
    while !stack.is_empty() {
        if guard.cancelled() {
            return Err(CANCELLED.into());
        }
        let batch: Vec<_> = stack.drain(stack.len().saturating_sub(PARALLEL_DIRS)..).collect();
        let mut set = tokio::task::JoinSet::new();
        for (dir, depth) in batch {
            let s = s.clone();
            set.spawn(async move {
                let r = s.read_dir(dir.clone()).await;
                (dir, depth, r)
            });
        }
        while let Some(r) = set.join_next().await {
            let (dir, depth, list) = r.map_err(es)?;
            let Ok(list) = list else {
                t.unreadable += 1;
                continue;
            };
            for e in list {
                let name = e.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let a = e.metadata();
                if mode_is_dir(a.permissions) {
                    t.dirs += 1;
                    if depth >= MAX_DOWNLOAD_DEPTH {
                        t.unreadable += 1;
                    } else {
                        stack.push((join_posix(&dir, &name), depth + 1));
                    }
                } else {
                    t.files += 1;
                    t.bytes += a.size.unwrap_or(0);
                }
            }
            if t.files + t.dirs > MAX_DOWNLOAD_ENTRIES as u64 {
                return Err(format!("more than {MAX_DOWNLOAD_ENTRIES} files and folders"));
            }
        }
        if last.elapsed() >= PROGRESS_INTERVAL {
            last = Instant::now();
            let _ = on_progress.send(t);
        }
    }
    Ok(t)
}

// ── checksums ──

#[derive(Clone, Copy, Debug, PartialEq)]
enum HashAlg {
    Md5,
    Sha1,
    Sha224,
    Sha256,
    Sha384,
    Sha512,
}

impl HashAlg {
    fn parse(s: &str) -> Result<Self, String> {
        Ok(match s {
            "md5" => Self::Md5,
            "sha1" => Self::Sha1,
            "sha224" => Self::Sha224,
            "sha256" => Self::Sha256,
            "sha384" => Self::Sha384,
            "sha512" => Self::Sha512,
            _ => return Err(format!("unknown checksum algorithm {s:?}")),
        })
    }
    fn hex_len(self) -> usize {
        match self {
            Self::Md5 => 32,
            Self::Sha1 => 40,
            Self::Sha224 => 56,
            Self::Sha256 => 64,
            Self::Sha384 => 96,
            Self::Sha512 => 128,
        }
    }
    /// A POSIX sh script that reads one path from stdin and hashes that file with whichever
    /// tool the server has (GNU / busybox `*sum`, else BSD / macOS `shasum` / `md5`). The file
    /// name never becomes part of a command line, so no name can inject a command. The text is
    /// constant and free of `'`, `!`, `\` and newlines, which keeps it literal inside single
    /// quotes in sh, bash, zsh, fish, csh and tcsh alike (the login shell runs `sh -c '…'`).
    fn server_script(self) -> &'static str {
        match self {
            Self::Md5 => concat!(
                "IFS= read -r p || exit 126; ",
                "if command -v md5sum >/dev/null 2>&1; then exec md5sum -- \"$p\"; fi; ",
                "if command -v md5 >/dev/null 2>&1; then exec md5 -r -- \"$p\"; fi; exit 127"
            ),
            Self::Sha1 => concat!(
                "IFS= read -r p || exit 126; ",
                "if command -v sha1sum >/dev/null 2>&1; then exec sha1sum -- \"$p\"; fi; ",
                "if command -v shasum >/dev/null 2>&1; then exec shasum -a 1 -- \"$p\"; fi; exit 127"
            ),
            Self::Sha224 => concat!(
                "IFS= read -r p || exit 126; ",
                "if command -v sha224sum >/dev/null 2>&1; then exec sha224sum -- \"$p\"; fi; ",
                "if command -v shasum >/dev/null 2>&1; then exec shasum -a 224 -- \"$p\"; fi; exit 127"
            ),
            Self::Sha256 => concat!(
                "IFS= read -r p || exit 126; ",
                "if command -v sha256sum >/dev/null 2>&1; then exec sha256sum -- \"$p\"; fi; ",
                "if command -v shasum >/dev/null 2>&1; then exec shasum -a 256 -- \"$p\"; fi; exit 127"
            ),
            Self::Sha384 => concat!(
                "IFS= read -r p || exit 126; ",
                "if command -v sha384sum >/dev/null 2>&1; then exec sha384sum -- \"$p\"; fi; ",
                "if command -v shasum >/dev/null 2>&1; then exec shasum -a 384 -- \"$p\"; fi; exit 127"
            ),
            Self::Sha512 => concat!(
                "IFS= read -r p || exit 126; ",
                "if command -v sha512sum >/dev/null 2>&1; then exec sha512sum -- \"$p\"; fi; ",
                "if command -v shasum >/dev/null 2>&1; then exec shasum -a 512 -- \"$p\"; fi; exit 127"
            ),
        }
    }
}

/// The hash in a `*sum` / `shasum` / `md5 -r` output line ("<hex>  <name>"; GNU prefixes the
/// line with `\` when the name has a backslash or newline). None if it isn't one.
fn parse_hash_output(out: &[u8], alg: HashAlg) -> Option<String> {
    let tok = std::str::from_utf8(out).ok()?.split_whitespace().next()?;
    let tok = tok.strip_prefix('\\').unwrap_or(tok);
    (tok.len() == alg.hex_len() && tok.bytes().all(|b| b.is_ascii_hexdigit())).then(|| tok.to_ascii_lowercase())
}

async fn until_cancelled(guard: &TransferGuard<'_>) {
    while !guard.cancelled() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Hashes `path` on the server with its own tools: Ok(None) when that isn't possible there
/// (SFTP-only account, no shell, no tool, unexpected output).
async fn checksum_on_server(conn: &Conn, path: &str, alg: HashAlg, guard: &TransferGuard<'_>) -> Result<Option<String>, String> {
    if path.contains(['\n', '\r', '\0']) {
        return Ok(None); // can't be passed as one line
    }
    let Ok(mut ch) = conn.handle.channel_open_session().await else { return Ok(None) };
    if ch.exec(true, format!("sh -c '{}'", alg.server_script())).await.is_err()
        || ch.data(format!("{path}\n").as_bytes()).await.is_err()
        || ch.eof().await.is_err()
    {
        let _ = ch.close().await;
        return Ok(None);
    }
    let mut out = Vec::new();
    let mut status = None;
    loop {
        tokio::select! {
            msg = ch.wait() => match msg {
                Some(ChannelMsg::Data { data }) => {
                    if out.len() < 64 * 1024 {
                        out.extend_from_slice(&data);
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => status = Some(exit_status),
                Some(ChannelMsg::Failure) => break, // exec refused
                Some(ChannelMsg::Close) | None => break,
                Some(_) => {}
            },
            _ = until_cancelled(guard) => {
                let _ = ch.close().await;
                return Err(CANCELLED.into());
            }
        }
    }
    let _ = ch.close().await;
    Ok(if status == Some(0) { parse_hash_output(&out, alg) } else { None })
}

enum Hasher {
    Md5(md5::Context),
    Sha1(sha1::Sha1),
    Sha224(sha2::Sha224),
    Sha256(sha2::Sha256),
    Sha384(sha2::Sha384),
    Sha512(sha2::Sha512),
}

impl Hasher {
    fn new(alg: HashAlg) -> Self {
        use sha2::Digest;
        match alg {
            HashAlg::Md5 => Self::Md5(md5::Context::new()),
            HashAlg::Sha1 => Self::Sha1(sha1::Sha1::new()),
            HashAlg::Sha224 => Self::Sha224(sha2::Sha224::new()),
            HashAlg::Sha256 => Self::Sha256(sha2::Sha256::new()),
            HashAlg::Sha384 => Self::Sha384(sha2::Sha384::new()),
            HashAlg::Sha512 => Self::Sha512(sha2::Sha512::new()),
        }
    }
    fn update(&mut self, d: &[u8]) {
        use sha2::Digest;
        match self {
            Self::Md5(h) => h.consume(d),
            Self::Sha1(h) => h.update(d),
            Self::Sha224(h) => h.update(d),
            Self::Sha256(h) => h.update(d),
            Self::Sha384(h) => h.update(d),
            Self::Sha512(h) => h.update(d),
        }
    }
    fn hex(self) -> String {
        use sha2::Digest;
        match self {
            Self::Md5(h) => hex::encode(h.finalize().0),
            Self::Sha1(h) => hex::encode(h.finalize()),
            Self::Sha224(h) => hex::encode(h.finalize()),
            Self::Sha256(h) => hex::encode(h.finalize()),
            Self::Sha384(h) => hex::encode(h.finalize()),
            Self::Sha512(h) => hex::encode(h.finalize()),
        }
    }
}

/// Hashes `path` here, reading it over SFTP (works on every server, costs a download).
async fn checksum_over_sftp(s: &SftpSession, path: &str, alg: HashAlg, guard: &TransferGuard<'_>) -> Result<String, String> {
    let mut f = s.open(path.to_string()).await.map_err(|e| format!("{path}: {e}"))?;
    let mut h = Hasher::new(alg);
    let mut buf = vec![0u8; CHUNK];
    let res = loop {
        if guard.cancelled() {
            break Err(CANCELLED.to_string());
        }
        match f.read(&mut buf).await {
            Ok(0) => break Ok(()),
            Ok(n) => h.update(&buf[..n]),
            Err(e) => break Err(format!("{path}: {e}")),
        }
    };
    let _ = f.close().await;
    res.map(|()| h.hex())
}

#[derive(Serialize, Debug)]
pub struct Checksum {
    hash: String,
    /// "server": computed by the server's own tool; "sftp": the file was read over SFTP
    method: &'static str,
}

/// Checksum of one remote file (Properties → Checksum). `op_id` cancels (transfer_cancel).
#[tauri::command]
pub async fn sftp_checksum(
    app: State<'_, AppState>,
    st: State<'_, SftpState>,
    sftp_id: String,
    path: String,
    algorithm: String,
    op_id: String,
) -> Result<Checksum, String> {
    let alg = HashAlg::parse(&algorithm)?;
    let c = st.conn(&sftp_id)?;
    let guard = TransferGuard::new(&st, &op_id);
    if let Ok(conn) = app.conn(&c.conn_id) {
        if let Some(hash) = checksum_on_server(&conn, &path, alg, &guard).await? {
            return Ok(Checksum { hash, method: "server" });
        }
    }
    let hash = checksum_over_sftp(&c.session, &path, alg, &guard).await?;
    Ok(Checksum { hash, method: "sftp" })
}

// ───────────────────────── transfers ─────────────────────────

/// Removes the transfer's cancel flag when the transfer ends, however it ends.
struct TransferGuard<'a> {
    st: &'a SftpState,
    id: String,
    flag: Arc<AtomicBool>,
}

impl<'a> TransferGuard<'a> {
    fn new(st: &'a SftpState, id: &str) -> Self {
        // A cancel that arrived before the transfer started leaves a set flag behind: honour it.
        let flag = st
            .transfers
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone();
        Self { st, id: id.to_string(), flag }
    }
    fn cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }
}

impl Drop for TransferGuard<'_> {
    fn drop(&mut self) {
        self.st.transfers.lock().unwrap().remove(&self.id);
    }
}

struct Progress {
    ch: Channel<TransferProgress>,
    id: String,
    bytes: u64,
    total: u64,
    current: String,
    last: Instant,
}

impl Progress {
    fn new(ch: Channel<TransferProgress>, id: &str, total: u64) -> Self {
        let p = Self { ch, id: id.to_string(), bytes: 0, total, current: String::new(), last: Instant::now() };
        p.emit(false);
        p
    }
    fn emit(&self, done: bool) {
        let _ = self.ch.send(TransferProgress {
            transfer_id: self.id.clone(),
            bytes: self.bytes,
            total: self.total,
            current_file: self.current.clone(),
            done,
        });
    }
    fn file(&mut self, name: &str) {
        self.current = name.to_string();
        self.tick();
    }
    fn add(&mut self, n: u64) {
        self.bytes += n;
        self.tick();
    }
    fn tick(&mut self) {
        if self.last.elapsed() >= PROGRESS_INTERVAL {
            self.last = Instant::now();
            self.emit(false);
        }
    }
    fn done(&self) {
        self.emit(true);
    }
}

/// A transfer plan: directories to create (parents first) and files to copy, each with the
/// source's times to give the copy.
struct Plan<S, D> {
    dirs: Vec<(D, Times)>,
    files: Vec<(S, D, u64, Times)>,
    total: u64,
    /// items that get another name than their own (see `distinct_names`)
    renamed: u64,
}

impl<S, D> Plan<S, D> {
    fn new() -> Self {
        Self { dirs: Vec::new(), files: Vec::new(), total: 0, renamed: 0 }
    }
    fn file(&mut self, src: S, dst: D, size: u64, t: Times) {
        self.total += size;
        self.files.push((src, dst, size, t));
    }
}

enum CopyErr {
    Cancelled,
    Failed(String),
}

impl From<String> for CopyErr {
    fn from(s: String) -> Self {
        CopyErr::Failed(s)
    }
}

/// The form in which two names are one file on this PC: Windows and macOS ignore letter case.
/// (Upper case first, so that letters with more than one lower-case form meet too.)
fn name_key(n: &str) -> String {
    if cfg!(any(windows, target_os = "macos")) { n.to_uppercase().to_lowercase() } else { n.to_string() }
}

/// Names for the items `(name, is folder)` of one folder such that no two are the same file here.
/// A server can hold both `README` and `readme`, or `a:b` and `a_b` (one name once made safe):
/// the later one becomes `readme (2)`, instead of silently replacing the first.
/// Keep in sync with `distinctNames` in src/sftp/paths.ts.
fn distinct_names(items: &[(String, bool)]) -> Vec<String> {
    let mut used = HashSet::new();
    let taken: Vec<bool> = items.iter().map(|(n, _)| !used.insert(name_key(n))).collect();
    items
        .iter()
        .zip(taken)
        .map(|((name, is_dir), taken)| {
            if !taken {
                return name.clone();
            }
            let (stem, ext) = match name.rfind('.') {
                Some(i) if i > 0 && !is_dir => name.split_at(i),
                _ => (name.as_str(), ""),
            };
            let mut n = 2;
            loop {
                let candidate = format!("{stem} ({n}){ext}");
                if used.insert(name_key(&candidate)) {
                    return candidate;
                }
                n += 1;
            }
        })
        .collect()
}

/// Walk a remote tree. Symlinks to files are followed; symlinked directories inside the
/// tree are skipped (avoids loops). The root itself is followed if it is a link.
/// Every name the server returns is sanitized before it becomes part of a local path.
/// Planning honours Cancel and is bounded (depth and entry count), since the tree is server data.
async fn plan_download(
    s: &SftpSession,
    remote: &str,
    local: &Path,
    guard: &TransferGuard<'_>,
) -> Result<Plan<String, PathBuf>, String> {
    let mut plan = Plan::new();
    let root = s.metadata(remote.to_string()).await.map_err(|e| format!("{remote}: {e}"))?;
    if !mode_is_dir(root.permissions) {
        plan.file(remote.to_string(), local.to_path_buf(), root.size.unwrap_or(0), Times::of_remote(&root));
        return Ok(plan);
    }
    let mut stack = vec![(remote.to_string(), local.to_path_buf(), 0usize, Times::of_remote(&root))];
    while let Some((rdir, ldir, depth, times)) = stack.pop() {
        if guard.cancelled() {
            return Err(CANCELLED.into());
        }
        if depth > MAX_DOWNLOAD_DEPTH {
            return Err(format!("{rdir}: directory tree is deeper than {MAX_DOWNLOAD_DEPTH} levels"));
        }
        plan.dirs.push((ldir.clone(), times));
        let mut entries = Vec::new();
        for e in s.read_dir(rdir.clone()).await.map_err(|e| format!("{rdir}: {e}"))? {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let safe = safe_local_name(&name).map_err(|e| format!("{rdir}: {e}"))?;
            entries.push((name, safe, e.metadata()));
        }
        entries.sort_by(|a, b| a.0.cmp(&b.0)); // the same item gets the same name every time
        let items: Vec<(String, bool)> = entries.iter().map(|(_, safe, a)| (safe.clone(), mode_is_dir(a.permissions))).collect();
        for ((name, safe, attrs), lname) in entries.into_iter().zip(distinct_names(&items)) {
            if plan.dirs.len() + plan.files.len() + stack.len() > MAX_DOWNLOAD_ENTRIES {
                return Err(format!("{remote}: more than {MAX_DOWNLOAD_ENTRIES} files and folders — download it in parts"));
            }
            let rpath = join_posix(&rdir, &name);
            let lpath = ldir.join(&lname);
            if mode_is_symlink(attrs.permissions) {
                match s.metadata(rpath.clone()).await {
                    Ok(t) if mode_is_dir(t.permissions) => continue,
                    Ok(t) => plan.file(rpath, lpath, t.size.unwrap_or(0), Times::of_remote(&t)),
                    Err(_) => continue, // broken link
                }
            } else if mode_is_dir(attrs.permissions) {
                stack.push((rpath, lpath, depth + 1, Times::of_remote(&attrs)));
            } else {
                plan.file(rpath, lpath, attrs.size.unwrap_or(0), Times::of_remote(&attrs));
            }
            plan.renamed += u64::from(lname != safe);
        }
    }
    Ok(plan)
}

fn plan_upload_blocking(local: &Path, remote: &str) -> Result<Plan<PathBuf, String>, String> {
    let mut plan = Plan::new();
    let root = std::fs::metadata(local).map_err(|e| format!("{}: {e}", local.display()))?;
    if !root.is_dir() {
        plan.file(local.to_path_buf(), remote.to_string(), root.len(), Times::of_local(&root));
        return Ok(plan);
    }
    let mut stack = vec![(local.to_path_buf(), remote.to_string(), Times::of_local(&root))];
    while let Some((ldir, rdir, times)) = stack.pop() {
        plan.dirs.push((rdir.clone(), times));
        let rd = std::fs::read_dir(&ldir).map_err(|e| format!("{}: {e}", ldir.display()))?;
        for e in rd {
            let e = e.map_err(|e| format!("{}: {e}", ldir.display()))?;
            let name = e.file_name().to_string_lossy().into_owned();
            let lpath = e.path();
            let rpath = join_posix(&rdir, &name);
            let ft = match e.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            if ft.is_symlink() {
                // follow links to files, skip links to directories (loops) and broken links
                match std::fs::metadata(&lpath) {
                    Ok(m) if m.is_file() => plan.file(lpath, rpath, m.len(), Times::of_local(&m)),
                    _ => continue,
                }
            } else if ft.is_dir() {
                let times = e.metadata().map(|m| Times::of_local(&m)).unwrap_or_default();
                stack.push((lpath, rpath, times));
            } else if ft.is_file() {
                let (size, times) = e.metadata().map(|m| (m.len(), Times::of_local(&m))).unwrap_or_default();
                plan.file(lpath, rpath, size, times);
            }
        }
    }
    Ok(plan)
}

/// A name for a file that is still being written. It is made in the folder of the file it will
/// become, so that taking its place is a mere rename.
pub(crate) fn part_name() -> String {
    format!(".hiway-{}.part", &uuid::Uuid::new_v4().simple().to_string()[..8])
}

/// A name made by `part_name`.
pub(crate) fn is_part_name(n: &str) -> bool {
    n.starts_with(".hiway-") && n.ends_with(".part")
}

/// Gives a completed download its real name, replacing the file that has it now (only with
/// `overwrite`: another download may have put one there meanwhile).
async fn put_in_place(part: &Path, target: &Path, overwrite: bool) -> std::io::Result<()> {
    if !overwrite && tokio::fs::symlink_metadata(target).await.is_ok() {
        return Err(std::io::ErrorKind::AlreadyExists.into());
    }
    let mut tries = 0;
    loop {
        match tokio::fs::rename(part, target).await {
            // virus scanners and indexers like to open a file the moment it is written
            Err(e) if tries < 10 && (e.kind() == std::io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(32)) => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            r => return r,
        }
    }
}

/// Downloads one file. It is written under another name and only replaces what is at `local`
/// once it is complete: a failed or cancelled download leaves that as it was.
async fn download_file(
    s: &SftpSession,
    remote: &str,
    local: &Path,
    overwrite: bool,
    guard: &TransferGuard<'_>,
    prog: &mut Progress,
    buf: &mut [u8],
) -> Result<(), CopyErr> {
    let mut src = s.open(remote.to_string()).await.map_err(|e| format!("{remote}: {e}"))?;
    // a link keeps pointing where it does: the file it leads to is the one replaced
    let is_link = tokio::fs::symlink_metadata(local).await.is_ok_and(|m| m.file_type().is_symlink());
    let target = match is_link {
        true => tokio::fs::canonicalize(local).await.unwrap_or_else(|_| local.to_path_buf()),
        false => local.to_path_buf(),
    };
    if tokio::fs::metadata(&target).await.is_ok_and(|m| m.is_dir()) {
        return Err(format!("{}: there is a folder of this name", local.display()).into());
    }
    let part = target.with_file_name(part_name());
    let mut dst = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)
        .await
        .map_err(|e| format!("{}: {e}", local.display()))?;
    let mut res: Result<(), CopyErr> = async {
        loop {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            // Fill the buffer from the (pipelined) SFTP reader, then hand it to the local file.
            let mut filled = 0;
            while filled < buf.len() {
                let n = src.read(&mut buf[filled..]).await.map_err(|e| format!("{remote}: {e}"))?;
                if n == 0 {
                    break;
                }
                filled += n;
            }
            if filled == 0 {
                break;
            }
            dst.write_all(&buf[..filled]).await.map_err(|e| format!("{}: {e}", local.display()))?;
            prog.add(filled as u64);
            if filled < buf.len() {
                break;
            }
        }
        dst.flush().await.map_err(|e| format!("{}: {e}", local.display()))?;
        Ok(())
    }
    .await;
    let _ = src.close().await;
    // closed for sure before its times are set (a late close could stamp "now" on it)
    drop(dst.into_std().await);
    if res.is_ok() {
        res = put_in_place(&part, &target, overwrite).await.map_err(|e| format!("cannot replace {}: {e}", local.display()).into());
    }
    if res.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    res
}

/// `name` in the folder of the remote path `p`.
fn posix_sibling(p: &str, name: &str) -> String {
    match p.rfind('/') {
        Some(i) => format!("{}{name}", &p[..=i]),
        None => name.to_string(),
    }
}

/// A remote file open for an upload.
struct Dest {
    file: RemoteFile,
    kind: DestKind,
}

enum DestKind {
    /// nothing had this name before
    New,
    /// written beside `target`, which it replaces once complete
    Beside { part: String, target: String, mode: u32 },
    /// written over the old contents: asked for, or the file cannot be replaced as a whole
    InPlace,
}

/// What an upload does with a file that is there already.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Existing {
    /// leaves it alone; the upload fails
    Keep,
    /// replaces it as a whole, by a new file
    Replace,
    /// Writes into it. A program that has it open, such as a server with its log, goes on using
    /// a file that was replaced, which nobody can see anymore. So this is for edited files.
    Rewrite,
}

/// Opens `remote` for an upload.
async fn open_dest(s: &SftpSession, remote: &str, existing: Existing) -> Result<Dest, String> {
    let fail = |e: russh_sftp::client::error::Error| format!("{remote}: {e}");
    let create_new = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
    let refused = match s.open_with_flags(remote.to_string(), create_new).await {
        Ok(file) => return Ok(Dest { file, kind: DestKind::New }),
        Err(e) => e,
    };
    let entry = match s.symlink_metadata(remote.to_string()).await {
        Ok(a) => a,
        // nothing there, so it was refused for another reason: perhaps a server without EXCLUDE
        Err(russh_sftp::client::error::Error::Status(st)) if st.status_code == StatusCode::NoSuchFile => {
            let file = s.create(remote.to_string()).await.map_err(fail)?;
            return Ok(Dest { file, kind: DestKind::New });
        }
        Err(_) => return Err(fail(refused)),
    };
    match existing {
        Existing::Keep => return Err(format!("{remote} already exists on the server")),
        Existing::Replace => {}
        Existing::Rewrite => {
            // (one that may not be written to, e.g. read-only, can perhaps be replaced)
            if let Ok(file) = s.open_with_flags(remote.to_string(), OpenFlags::WRITE | OpenFlags::TRUNCATE).await {
                return Ok(Dest { file, kind: DestKind::InPlace });
            }
        }
    }
    // a link keeps pointing where it does: the file it leads to is the one replaced
    let target = match mode_is_symlink(entry.permissions) {
        true => s.canonicalize(remote.to_string()).await.ok().map(|p| p.to_string()),
        false => Some(remote.to_string()),
    };
    if let Some(target) = target {
        if let Ok(old) = s.metadata(target.clone()).await {
            if mode_is_dir(old.permissions) {
                return Err(format!("{remote}: there is a folder of this name on the server"));
            }
            if let Some(d) = open_beside(s, target, &old).await {
                return Ok(d);
            }
        }
    }
    let file = s.create(remote.to_string()).await.map_err(fail)?;
    Ok(Dest { file, kind: DestKind::InPlace })
}

/// Opens a new file that can take the place of `target`: in the same folder, with the same
/// owner, group and permissions. None if that cannot be had (the folder is not writable, the
/// file belongs to someone else, it is a device, …).
async fn open_beside(s: &SftpSession, target: String, old: &FileAttributes) -> Option<Dest> {
    if old.permissions? & 0o170000 != 0o100000 {
        return None; // not a regular file
    }
    let mode = old.permissions? & 0o7777;
    let part = posix_sibling(&target, &part_name());
    let attrs = |permissions, uid, gid| FileAttributes { permissions, uid, gid, ..FileAttributes::empty() };
    let same = |a: &FileAttributes| a.permissions.map(|m| m & 0o7777) == Some(mode) && (a.uid, a.gid) == (old.uid, old.gid);
    let create_new = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
    let mut file = s.open_with_flags_and_attributes(part.clone(), create_new, attrs(Some(mode & 0o777), None, None)).await.ok()?;
    let fits: Option<bool> = async {
        let now = s.metadata(part.clone()).await.ok()?;
        if same(&now) {
            return Some(true);
        }
        if (now.uid, now.gid) != (old.uid, old.gid) {
            // SFTP v3 sets both together; before the permissions, which a chown can change
            s.set_metadata(part.clone(), attrs(None, Some(old.uid?), Some(old.gid?))).await.ok()?;
        }
        s.set_metadata(part.clone(), attrs(Some(mode), None, None)).await.ok()?;
        Some(same(&s.metadata(part.clone()).await.ok()?))
    }
    .await;
    if fits != Some(true) {
        let _ = file.shutdown().await;
        let _ = s.remove_file(part).await;
        return None;
    }
    Some(Dest { file, kind: DestKind::Beside { part, target, mode } })
}

/// Renames the complete `part` to `target`, replacing the file there.
async fn take_place(s: &SftpSession, part: &str, target: &str, mode: u32) -> Result<(), String> {
    let fail = |e: russh_sftp::client::error::Error| format!("cannot replace {target}: {e}");
    if mode & 0o6000 != 0 {
        // writing to a file can clear its set-user/group-ID bits
        let a = FileAttributes { permissions: Some(mode), ..FileAttributes::empty() };
        s.set_metadata(part.to_string(), a).await.map_err(fail)?;
    }
    if s.posix_rename(part.to_string(), target.to_string()).await.map_err(fail)? {
        return Ok(());
    }
    // A plain SFTP rename never replaces a file: move the old one out of the way first, and
    // back again if the new one cannot take its place.
    let old = posix_sibling(target, &part_name().replace(".part", ".old"));
    s.rename(target.to_string(), old.clone()).await.map_err(fail)?;
    if let Err(e) = s.rename(part.to_string(), target.to_string()).await {
        return Err(match s.rename(old.clone(), target.to_string()).await {
            Ok(()) => fail(e),
            Err(_) => format!("{}. The previous version is now {old}", fail(e)),
        });
    }
    let _ = s.remove_file(old).await;
    Ok(())
}

/// Uploads one file. An existing file is replaced only once the new one is complete, so a
/// failed or cancelled upload leaves it as it was (or says so where that is not possible).
async fn upload_file(
    s: &SftpSession,
    local: &Path,
    remote: &str,
    existing: Existing,
    guard: &TransferGuard<'_>,
    prog: &mut Progress,
    buf: &mut [u8],
) -> Result<(), CopyErr> {
    let mut src = tokio::fs::File::open(local).await.map_err(|e| format!("{}: {e}", local.display()))?;
    let Dest { file: mut dst, kind } = open_dest(s, remote, existing).await?;
    let res: Result<(), CopyErr> = async {
        loop {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            let n = src.read(buf).await.map_err(|e| format!("{}: {e}", local.display()))?;
            if n == 0 {
                break;
            }
            // poll_write only queues WRITE requests until the in-flight limit is hit -> pipelined.
            dst.write_all(&buf[..n]).await.map_err(|e| format!("{remote}: {e}"))?;
            prog.add(n as u64);
        }
        // shutdown waits for all outstanding write acks and closes the handle (no fsync).
        dst.shutdown().await.map_err(|e| format!("{remote}: {e}"))?;
        Ok(())
    }
    .await;
    drop(dst); // after an error: closes the handle (fire-and-forget) before removing
    match (res, kind) {
        (Ok(()), DestKind::New | DestKind::InPlace) => Ok(()),
        (Ok(()), DestKind::Beside { part, target, mode }) => {
            let done = take_place(s, &part, &target, mode).await;
            if done.is_err() {
                let _ = s.remove_file(part).await;
            }
            Ok(done?)
        }
        (Err(e), DestKind::New) => {
            let _ = s.remove_file(remote.to_string()).await;
            Err(e)
        }
        (Err(e), DestKind::Beside { part, .. }) => {
            let _ = s.remove_file(part).await;
            Err(e)
        }
        (Err(e), DestKind::InPlace) => {
            let why = match e {
                CopyErr::Cancelled => format!("{remote}: cancelled"),
                CopyErr::Failed(e) => e,
            };
            Err(CopyErr::Failed(format!("{why}. This file was overwritten in place: the one on the server is now incomplete")))
        }
    }
}

fn finish(res: Result<(), CopyErr>) -> Result<(), String> {
    match res {
        Ok(()) => Ok(()),
        Err(CopyErr::Cancelled) => Err(CANCELLED.into()),
        Err(CopyErr::Failed(e)) => Err(e),
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Downloaded {
    /// items inside a folder that were given another name, as theirs were not distinct here
    renamed: u64,
}

/// `overwrite`: the user agreed to replace what is at `local_path`; without it that is an error.
#[tauri::command]
pub async fn sftp_download(
    st: State<'_, SftpState>,
    sftp_id: String,
    remote_path: String,
    local_path: String,
    overwrite: bool,
    transfer_id: String,
    on_progress: Channel<TransferProgress>,
) -> Result<Downloaded, String> {
    let s = st.get(&sftp_id)?;
    let guard = TransferGuard::new(&st, &transfer_id);
    download(&s, &remote_path, Path::new(&local_path), overwrite, &guard, on_progress).await
}

async fn download(
    s: &SftpSession,
    remote: &str,
    local: &Path,
    overwrite: bool,
    guard: &TransferGuard<'_>,
    on_progress: Channel<TransferProgress>,
) -> Result<Downloaded, String> {
    check_local_target(local)?;
    if !overwrite && tokio::fs::symlink_metadata(local).await.is_ok() {
        return Err(format!("{} already exists", local.display()));
    }
    let plan = plan_download(s, remote, local, guard).await?;
    let mut prog = Progress::new(on_progress, &guard.id, plan.total);

    let res: Result<(), CopyErr> = async {
        for (d, _) in &plan.dirs {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            tokio::fs::create_dir_all(d).await.map_err(|e| format!("{}: {e}", d.display()))?;
        }
        let mut buf = vec![0u8; CHUNK];
        for (src, dst, _, times) in &plan.files {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            if let Some(parent) = dst.parent() {
                if !parent.as_os_str().is_empty() {
                    tokio::fs::create_dir_all(parent).await.map_err(|e| format!("{}: {e}", parent.display()))?;
                }
            }
            prog.file(posix_basename(src));
            download_file(s, src, dst, overwrite, guard, &mut prog, &mut buf).await?;
            set_local_times(dst, *times).await;
        }
        // folders last, innermost first: writing into a folder changes its modification time
        for (d, times) in plan.dirs.iter().rev() {
            set_local_times(d, *times).await;
        }
        Ok(())
    }
    .await;
    if res.is_ok() {
        prog.done();
    }
    finish(res).map(|()| Downloaded { renamed: plan.renamed })
}

/// `overwrite`: the user agreed to replace what is at `remote_path`; without it that is an error.
/// `in_place`: then write into that file instead of replacing it (see `Existing::Rewrite`).
#[tauri::command]
pub async fn sftp_upload(
    st: State<'_, SftpState>,
    sftp_id: String,
    local_path: String,
    remote_path: String,
    overwrite: bool,
    in_place: bool,
    transfer_id: String,
    on_progress: Channel<TransferProgress>,
) -> Result<(), String> {
    let s = st.get(&sftp_id)?;
    let guard = TransferGuard::new(&st, &transfer_id);
    let existing = match (overwrite, in_place) {
        (false, _) => Existing::Keep,
        (true, false) => Existing::Replace,
        (true, true) => Existing::Rewrite,
    };
    upload(&s, Path::new(&local_path), &remote_path, existing, &guard, on_progress).await
}

async fn upload(
    s: &SftpSession,
    local: &Path,
    remote: &str,
    existing: Existing,
    guard: &TransferGuard<'_>,
    on_progress: Channel<TransferProgress>,
) -> Result<(), String> {
    let (local_root, remote_root) = (local.to_path_buf(), remote.to_string());
    let plan = tokio::task::spawn_blocking(move || plan_upload_blocking(&local_root, &remote_root))
        .await
        .map_err(es)??;
    // (a single file is checked when it is opened)
    if existing == Existing::Keep && !plan.dirs.is_empty() && s.symlink_metadata(remote.to_string()).await.is_ok() {
        return Err(format!("{remote} already exists on the server"));
    }
    let mut prog = Progress::new(on_progress, &guard.id, plan.total);

    let res: Result<(), CopyErr> = async {
        for (d, _) in &plan.dirs {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            // ignore "already exists"; verify it's a directory afterwards
            if let Err(e) = s.create_dir(d.clone()).await {
                match s.metadata(d.clone()).await {
                    Ok(a) if mode_is_dir(a.permissions) => {}
                    _ => return Err(CopyErr::Failed(format!("{d}: {e}"))),
                }
            }
        }
        let mut buf = vec![0u8; CHUNK];
        for (src, dst, _, times) in &plan.files {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            let name = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            prog.file(&name);
            upload_file(s, src, dst, existing, guard, &mut prog, &mut buf).await?;
            set_remote_times(s, dst, *times).await;
        }
        // folders last, innermost first: writing into a folder changes its modification time
        for (d, times) in plan.dirs.iter().rev() {
            set_remote_times(s, d, *times).await;
        }
        Ok(())
    }
    .await;
    if res.is_ok() {
        prog.done();
    }
    finish(res)
}

#[tauri::command]
pub async fn transfer_cancel(st: State<'_, SftpState>, transfer_id: String) -> Result<(), String> {
    st.transfers
        .lock()
        .unwrap()
        .entry(transfer_id)
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .store(true, Ordering::Relaxed);
    Ok(())
}

// ───────────────────────── local filesystem ─────────────────────────

#[tauri::command]
pub async fn local_home() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .ok_or_else(|| "cannot determine home directory".to_string())
}

#[tauri::command]
pub async fn local_drives() -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(|| {
            (b'A'..=b'Z')
                .map(|c| format!("{}:\\", c as char))
                .filter(|d| Path::new(d).exists())
                .collect::<Vec<_>>()
        })
        .await
        .map_err(es)
    }
    #[cfg(not(windows))]
    {
        Ok(vec!["/".to_string()])
    }
}

fn unix_secs(t: std::io::Result<SystemTime>) -> Option<u64> {
    t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs())
}

#[cfg(unix)]
fn local_perm_string(m: &std::fs::Metadata) -> String {
    use std::os::unix::fs::PermissionsExt;
    perm_string(Some(m.permissions().mode()))
}

#[cfg(not(unix))]
fn local_perm_string(_m: &std::fs::Metadata) -> String {
    String::new()
}

fn local_list_blocking(path: &str) -> Result<Vec<FileEntry>, String> {
    let mut dir = PathBuf::from(path);
    // "C:" means "current dir on drive C" on Windows; users mean the drive root.
    if cfg!(windows) && path.len() == 2 && path.ends_with(':') {
        dir = PathBuf::from(format!("{path}\\"));
    }
    let rd = std::fs::read_dir(&dir).map_err(|e| format!("{path}: {e}"))?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let p = e.path();
        let Ok(lmeta) = std::fs::symlink_metadata(&p) else { continue };
        let is_symlink = lmeta.file_type().is_symlink();
        // follow links for type/size; fall back to the link itself when broken
        let meta = if is_symlink { std::fs::metadata(&p).unwrap_or(lmeta.clone()) } else { lmeta.clone() };
        let is_dir = meta.is_dir();
        let permissions = local_perm_string(&lmeta);
        out.push(FileEntry {
            name,
            path: p.to_string_lossy().into_owned(),
            is_dir,
            is_symlink,
            size: if is_dir { 0 } else { meta.len() },
            mtime: unix_secs(meta.modified()),
            permissions,
            owner: None,
            group: None,
            uid: None,
            gid: None,
        });
    }
    sort_entries(&mut out);
    Ok(out)
}

#[tauri::command]
pub async fn local_list(path: String) -> Result<Vec<FileEntry>, String> {
    tokio::task::spawn_blocking(move || local_list_blocking(&path)).await.map_err(es)?
}

/// Create a local directory (parents included).
#[tauri::command]
pub async fn local_mkdir(path: String) -> Result<(), String> {
    tokio::fs::create_dir_all(&path).await.map_err(|e| format!("{path}: {e}"))
}

/// Rename / move a local file or directory. Refuses to overwrite an existing target.
/// Makes a new, empty file. One that is there already stays as it is.
#[tauri::command]
pub async fn local_create_file(path: String) -> Result<(), String> {
    let r = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&path).await;
    r.map(|_| ()).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => format!("{path} already exists"),
        _ => format!("{path}: {e}"),
    })
}

#[tauri::command]
pub async fn local_rename(from: String, to: String) -> Result<(), String> {
    if tokio::fs::symlink_metadata(&to).await.is_ok() {
        return Err(format!("{to} already exists"));
    }
    tokio::fs::rename(&from, &to).await.map_err(|e| format!("{from} -> {to}: {e}"))
}

/// Move local files/directories to the Recycle Bin (recoverable) — never a permanent delete.
#[tauri::command]
pub async fn local_remove(paths: Vec<String>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || trash::delete_all(&paths).map_err(|e| format!("move to Recycle Bin failed: {e}")))
        .await
        .map_err(es)?
}

/// Last-modified time of a local file in milliseconds, or None if it doesn't exist.
#[tauri::command]
pub fn local_mtime(path: String) -> Option<f64> {
    let m = std::fs::metadata(&path).ok()?;
    let t = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(t.as_millis() as f64)
}

/// Permanently delete one local file or directory tree (no Recycle Bin). Used only after a
/// "move to server" upload has succeeded. Links (symlinks / junctions) are removed themselves,
/// never followed, so nothing outside the tree is touched.
#[tauri::command]
pub async fn local_delete_permanent(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let p = Path::new(&path);
        let meta = std::fs::symlink_metadata(p).map_err(|e| format!("{path}: {e}"))?;
        let ft = meta.file_type();
        let res = if ft.is_symlink() {
            // a directory symlink / junction on Windows must be removed with remove_dir
            std::fs::remove_file(p).or_else(|_| std::fs::remove_dir(p))
        } else if ft.is_dir() {
            std::fs::remove_dir_all(p)
        } else {
            std::fs::remove_file(p)
        };
        res.map_err(|e| format!("{path}: {e}"))
    })
    .await
    .map_err(es)?
}

#[cfg(test)]
mod transfer_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn perm_strings() {
        assert_eq!(perm_string(None), "");
        assert_eq!(perm_string(Some(0o040755)), "drwxr-xr-x");
        assert_eq!(perm_string(Some(0o100644)), "-rw-r--r--");
        assert_eq!(perm_string(Some(0o120777)), "lrwxrwxrwx");
        assert_eq!(perm_string(Some(0o104755)), "-rwsr-xr-x");
        assert_eq!(perm_string(Some(0o102644)), "-rw-r-Sr--");
        assert_eq!(perm_string(Some(0o041777)), "drwxrwxrwt");
        assert_eq!(perm_string(Some(0o041776)), "drwxrwxrwT");
        assert_eq!(perm_string(Some(0o000600)), "-rw-------");
        assert_eq!(perm_string(Some(0o020620)), "crw--w----");
    }

    #[test]
    fn mode_types() {
        assert!(mode_is_dir(Some(0o040755)));
        assert!(!mode_is_dir(Some(0o120777)));
        assert!(mode_is_symlink(Some(0o120777)));
        assert!(!mode_is_dir(None));
    }

    #[test]
    fn posix_join() {
        assert_eq!(join_posix("/", "etc"), "/etc");
        assert_eq!(join_posix("/home/u", "a.txt"), "/home/u/a.txt");
        assert_eq!(join_posix("/home/u/", "a.txt"), "/home/u/a.txt");
        assert_eq!(join_posix("", "a"), "a");
        assert_eq!(posix_basename("/a/b/c.txt"), "c.txt");
        assert_eq!(posix_basename("/a/b/"), "b");
        assert_eq!(posix_basename("x"), "x");
    }

    #[test]
    fn server_names_cannot_escape_the_download_folder() {
        // classic traversal / absolute / UNC / drive-relative / ADS payloads
        for evil in [
            r"..\..\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\x.cmd",
            r"C:\Windows\System32\evil.dll",
            r"C:evil.txt",
            r"\\attacker\share\x.exe",
            r"\Windows\x",
            "file.txt:hidden",
            "..\\",
            "...",
            " .. ",
        ] {
            let safe = safe_local_name(evil).unwrap();
            let base = Path::new(if cfg!(windows) { r"C:\Users\me\Downloads" } else { "/home/me/dl" });
            let joined = base.join(&safe);
            assert_eq!(joined.parent(), Some(base), "{evil:?} -> {safe:?} escaped");
            assert!(!safe.contains(['\\', ':', '/']), "{evil:?} -> {safe:?}");
            assert!(!safe.ends_with(['.', ' ']), "{evil:?} -> {safe:?}");
        }
        // impossible as a single POSIX name: refuse the transfer
        for evil in ["", ".", "..", "../../etc/passwd", "a/b", "nul\0byte"] {
            assert!(safe_local_name(evil).is_err(), "{evil:?} accepted");
        }
    }

    #[test]
    fn ordinary_names_survive_sanitizing() {
        assert_eq!(safe_local_name("report.pdf").unwrap(), "report.pdf");
        assert_eq!(safe_local_name(".bashrc").unwrap(), ".bashrc");
        assert_eq!(safe_local_name("ünïcødé ✓.txt").unwrap(), "ünïcødé ✓.txt");
        assert_eq!(safe_local_name("backup 10:30.tar").unwrap(), "backup 10_30.tar");
        assert_eq!(safe_local_name("what?.txt").unwrap(), "what_.txt");
        assert_eq!(safe_local_name("trailing.").unwrap(), "trailing_");
        assert_eq!(safe_local_name("CON").unwrap(), "_CON");
        assert_eq!(safe_local_name("nul.tar.gz").unwrap(), "_nul.tar.gz");
        assert_eq!(safe_local_name("lpt1 .txt").unwrap(), "_lpt1 .txt");
        assert_eq!(safe_local_name("console").unwrap(), "console");
        assert_eq!(safe_local_name("tab\there").unwrap(), "tab_here");
    }

    #[test]
    fn display_reordering_characters_are_neutralized() {
        // "invoice<RLO>fdp.exe" would show as "invoiceexe.pdf" in Explorer
        assert_eq!(safe_local_name("invoice\u{202E}fdp.exe").unwrap(), "invoice_fdp.exe");
        for c in ['\u{061C}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202D}', '\u{2066}', '\u{2069}'] {
            let n = safe_local_name(&format!("a{c}b")).unwrap();
            assert_eq!(n, "a_b", "U+{:04X}", c as u32);
        }
        // ordinary right-to-left text stays as it is
        assert_eq!(safe_local_name("שלום.txt").unwrap(), "שלום.txt");
    }

    #[test]
    fn local_download_target_is_checked() {
        if cfg!(windows) {
            assert!(check_local_target(Path::new(r"C:\Users\me\Downloads\a.txt")).is_ok());
            assert!(check_local_target(Path::new(r"C:\Users\me\Downloads\..\..\Startup\a.cmd")).is_err());
            assert!(check_local_target(Path::new(r"C:\Users\me\Downloads\a.txt:ads")).is_err());
            assert!(check_local_target(Path::new(r"relative\a.txt")).is_err());
            assert!(check_local_target(Path::new(r"C:\Users\me\CON")).is_err());
        } else {
            assert!(check_local_target(Path::new("/home/me/a.txt")).is_ok());
            assert!(check_local_target(Path::new("/home/me/../../etc/a")).is_err());
            assert!(check_local_target(Path::new("rel/a")).is_err());
        }
    }

    fn fe(name: &str, is_dir: bool) -> FileEntry {
        FileEntry {
            name: name.into(),
            path: name.into(),
            is_dir,
            is_symlink: false,
            size: 0,
            mtime: None,
            permissions: String::new(),
            owner: None,
            group: None,
            uid: None,
            gid: None,
        }
    }

    #[test]
    fn sorting() {
        let mut v = vec![fe("b.txt", false), fe("Zeta", true), fe("A.txt", false), fe("alpha", true)];
        sort_entries(&mut v);
        let names: Vec<_> = v.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["alpha", "Zeta", "A.txt", "b.txt"]);
    }

    #[test]
    fn owners() {
        let none = IdNames::default();
        let a = FileAttributes { uid: Some(1000), gid: Some(100), ..Default::default() };
        assert_eq!(owner_of(&a, &none), (Some("1000".into()), Some("100".into())));
        let b = FileAttributes { uid: Some(0), user: Some("root".into()), gid: Some(0), group: Some("wheel".into()), ..Default::default() };
        assert_eq!(owner_of(&b, &none), (Some("root".into()), Some("wheel".into())));
        let names = IdNames {
            users: parse_id_file("root:x:0:0:root:/root:/bin/bash\nalice:x:1000:1000::/home/alice:/bin/bash\n"),
            groups: parse_id_file("root:x:0:\nalice:x:1000:\n"),
        };
        assert_eq!(owner_of(&a, &names), (Some("alice".into()), Some("100".into())));
        assert_eq!(owner_of(&FileAttributes::default(), &names), (None, None));
    }

    #[test]
    fn id_files_are_parsed_defensively() {
        let m = parse_id_file(concat!(
            "# comment\n",
            "root:x:0:0:root:/root:/bin/bash\n",
            "toor:x:0:0:second name of uid 0:/root:/bin/sh\n", // first name wins
            "+nisuser::::::\n",
            "bad:x:notanumber:0::/:/bin/sh\n",
            "space user:x:5:5::/:/bin/sh\n",
            "evil\u{202E}txt:x:6:6::/:/bin/sh\n",
            "\n",
            "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\r\n",
            "www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin",
        ));
        let v: Vec<_> = m.iter().map(|(i, n)| (*i, n.as_str())).collect();
        assert_eq!(v, [(0, "root"), (33, "www-data"), (65534, "nobody")]);
    }

    #[test]
    fn property_changes() {
        let ch = PropChange { set_mode: 0o644, clear_mode: 0o7133, add_x_to_dirs: true, ..Default::default() };
        assert_eq!(ch.mode_for(0o100777, false), 0o644);
        assert_eq!(ch.mode_for(0o040700, true), 0o755);
        // bits in neither mask stay: g+w only
        let gw = PropChange { set_mode: 0o020, ..Default::default() };
        assert_eq!(gw.mode_for(0o104755, false), 0o4775);
        assert!(gw.touches_mode(false));
        // add x to folders alone: only where read is allowed, files untouched
        let ax = PropChange { add_x_to_dirs: true, ..Default::default() };
        assert!(!ax.touches_mode(false));
        assert!(ax.touches_mode(true));
        assert_eq!(ax.mode_for(0o040640, true), 0o750);
        let none = PropChange::default();
        assert!(!none.touches_mode(true));
    }

    #[test]
    fn checksum_scripts_are_constant_and_quote_safe() {
        for alg in [HashAlg::Md5, HashAlg::Sha1, HashAlg::Sha224, HashAlg::Sha256, HashAlg::Sha384, HashAlg::Sha512] {
            let s = alg.server_script();
            assert!(!s.contains(['\'', '!', '\\', '\n', '\r']), "{alg:?}: {s}");
            assert!(s.starts_with("IFS= read -r p || exit 126; ") && s.ends_with("exit 127"), "{alg:?}");
            assert!(s.matches("-- \"$p\"").count() == 2, "{alg:?}");
        }
        assert_eq!(HashAlg::parse("sha256").unwrap(), HashAlg::Sha256);
        assert!(HashAlg::parse("sha256; rm -rf ~").is_err());
    }

    #[test]
    fn checksum_output_is_validated() {
        let h = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(parse_hash_output(format!("{h}  /tmp/empty\n").as_bytes(), HashAlg::Sha256).as_deref(), Some(h));
        // GNU escapes odd names with a leading backslash; shasum / md5 -r look the same
        assert_eq!(parse_hash_output(format!("\\{h}  a\\\\b\n").as_bytes(), HashAlg::Sha256).as_deref(), Some(h));
        assert_eq!(parse_hash_output(h.to_uppercase().as_bytes(), HashAlg::Sha256).as_deref(), Some(h));
        assert!(parse_hash_output(b"", HashAlg::Sha256).is_none());
        assert!(parse_hash_output(format!("{h} x").as_bytes(), HashAlg::Md5).is_none()); // wrong length
        assert!(parse_hash_output(b"sh: sha256sum: not found", HashAlg::Sha256).is_none());
        assert!(parse_hash_output(b"zz3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", HashAlg::Sha256).is_none());
    }

    #[test]
    fn local_hashes() {
        let digest = |alg| {
            let mut h = Hasher::new(alg);
            h.update(b"ab");
            h.update(b"c");
            h.hex()
        };
        assert_eq!(digest(HashAlg::Md5), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(digest(HashAlg::Sha1), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(digest(HashAlg::Sha256), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(digest(HashAlg::Sha224).len(), 56);
        assert_eq!(digest(HashAlg::Sha384).len(), 96);
        assert_eq!(digest(HashAlg::Sha512).len(), 128);
    }

    #[test]
    fn times() {
        let t = Times { atime: None, mtime: Some(1_700_000_000) };
        let a = t.remote_attrs().unwrap();
        assert_eq!((a.atime, a.mtime), (Some(1_700_000_000), Some(1_700_000_000))); // both, never 0
        assert!(a.permissions.is_none() && a.uid.is_none() && a.size.is_none());
        assert!(Times::default().remote_attrs().is_none());
        assert!(Times { atime: None, mtime: Some(u64::from(u32::MAX) + 1) }.remote_attrs().is_none());

        // local file and folder times are set (folders need backup semantics on Windows)
        let dir = std::env::temp_dir().join(format!("hiway-times-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("f.txt");
        std::fs::write(&f, b"x").unwrap();
        let want = Times { atime: Some(1_600_000_000), mtime: Some(1_500_000_000) };
        set_local_times_blocking(&f, want).unwrap();
        set_local_times_blocking(&dir, want).unwrap();
        for p in [&f, &dir] {
            let got = Times::of_local(&std::fs::metadata(p).unwrap());
            assert_eq!(got, want, "{}", p.display());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn local_listing_works() {
        let dir = std::env::temp_dir().join(format!("hiway-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("f.txt"), b"hello").unwrap();
        let v = local_list_blocking(dir.to_str().unwrap()).unwrap();
        assert_eq!(v.len(), 2);
        assert!(v[0].is_dir && v[0].name == "sub");
        assert_eq!(v[1].size, 5);
        assert!(v[1].mtime.is_some());
        let plan = plan_upload_blocking(&dir, "/r/x").unwrap();
        assert_eq!(plan.total, 5);
        assert_eq!(plan.dirs.len(), 2);
        assert_eq!(plan.files[0].1, "/r/x/f.txt");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
