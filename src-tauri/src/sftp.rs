//! SFTP + local filesystem commands.
//! Contract: see ../../src/api.ts (FileEntry, TransferProgress, sftp_* / local_* / transfer_cancel).

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use russh_sftp::client::{Config as SftpConfig, SftpSession};
use russh_sftp::protocol::FileAttributes;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::state::{es, AppState};

/// Error string returned by transfers that were cancelled (api.ts relies on it).
const CANCELLED: &str = "CANCELLED";
/// Size of the buffer used to move data between the SFTP pipeline and the local file.
const CHUNK: usize = 1024 * 1024;
/// Minimum delay between two progress events.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
/// Number of concurrent stat requests when resolving symlinks in a listing.
const STAT_CONCURRENCY: usize = 64;

#[derive(Default)]
pub struct SftpState {
    /// sftp_id -> (conn_id, session)
    sessions: Mutex<HashMap<String, (String, Arc<SftpSession>)>>,
    /// transfer_id -> cancel flag
    transfers: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl SftpState {
    fn get(&self, sftp_id: &str) -> Result<Arc<SftpSession>, String> {
        self.sessions
            .lock()
            .unwrap()
            .get(sftp_id)
            .map(|(_, s)| s.clone())
            .ok_or_else(|| format!("SFTP session {sftp_id} not found"))
    }
}

/// Drop every SFTP session that belongs to a (disconnected) connection.
pub fn close_all_for_conn(st: &SftpState, conn_id: &str) {
    let removed: Vec<Arc<SftpSession>> = {
        let mut map = st.sessions.lock().unwrap();
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, (c, _))| c == conn_id)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter().filter_map(|id| map.remove(&id)).map(|(_, s)| s).collect()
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
    pub owner: Option<String>,
    pub group: Option<String>,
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

fn owner_of(attrs: &FileAttributes) -> (Option<String>, Option<String>) {
    let owner = attrs.user.clone().filter(|s| !s.is_empty()).or_else(|| attrs.uid.map(|u| u.to_string()));
    let group = attrs.group.clone().filter(|s| !s.is_empty()).or_else(|| attrs.gid.map(|g| g.to_string()));
    (owner, group)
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
    st.sessions.lock().unwrap().insert(id.clone(), (conn_id, Arc::new(session)));
    Ok(id)
}

#[tauri::command]
pub async fn sftp_close(st: State<'_, SftpState>, sftp_id: String) -> Result<(), String> {
    let s = st.sessions.lock().unwrap().remove(&sftp_id);
    if let Some((_, s)) = s {
        let _ = s.close().await;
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
    let s = st.get(&sftp_id)?;
    let dir = s.read_dir(path.clone()).await.map_err(es)?;

    let mut out = Vec::new();
    let mut links: Vec<usize> = Vec::new();
    for e in dir {
        let name = e.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let attrs = e.metadata();
        let (owner, group) = owner_of(&attrs);
        let is_symlink = mode_is_symlink(attrs.permissions);
        if is_symlink {
            links.push(out.len());
        }
        out.push(FileEntry {
            path: join_posix(&path, &name),
            name,
            is_dir: mode_is_dir(attrs.permissions),
            is_symlink,
            size: attrs.size.unwrap_or(0),
            mtime: attrs.mtime.map(u64::from),
            permissions: perm_string(attrs.permissions),
            owner,
            group,
        });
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

/// A transfer plan: directories to create (parents first) and files to copy.
struct Plan<S, D> {
    dirs: Vec<D>,
    files: Vec<(S, D, u64)>,
    total: u64,
}

impl<S, D> Plan<S, D> {
    fn new() -> Self {
        Self { dirs: Vec::new(), files: Vec::new(), total: 0 }
    }
    fn file(&mut self, src: S, dst: D, size: u64) {
        self.total += size;
        self.files.push((src, dst, size));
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

/// Walk a remote tree. Symlinks to files are followed; symlinked directories inside the
/// tree are skipped (avoids loops). The root itself is followed if it is a link.
async fn plan_download(s: &SftpSession, remote: &str, local: &Path) -> Result<Plan<String, PathBuf>, String> {
    let mut plan = Plan::new();
    let root = s.metadata(remote.to_string()).await.map_err(|e| format!("{remote}: {e}"))?;
    if !mode_is_dir(root.permissions) {
        plan.file(remote.to_string(), local.to_path_buf(), root.size.unwrap_or(0));
        return Ok(plan);
    }
    let mut stack = vec![(remote.to_string(), local.to_path_buf())];
    while let Some((rdir, ldir)) = stack.pop() {
        plan.dirs.push(ldir.clone());
        let entries = s.read_dir(rdir.clone()).await.map_err(|e| format!("{rdir}: {e}"))?;
        for e in entries {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let rpath = join_posix(&rdir, &name);
            let lpath = ldir.join(&name);
            let attrs = e.metadata();
            if mode_is_symlink(attrs.permissions) {
                match s.metadata(rpath.clone()).await {
                    Ok(t) if mode_is_dir(t.permissions) => continue,
                    Ok(t) => plan.file(rpath, lpath, t.size.unwrap_or(0)),
                    Err(_) => continue, // broken link
                }
            } else if mode_is_dir(attrs.permissions) {
                stack.push((rpath, lpath));
            } else {
                plan.file(rpath, lpath, attrs.size.unwrap_or(0));
            }
        }
    }
    Ok(plan)
}

fn plan_upload_blocking(local: &Path, remote: &str) -> Result<Plan<PathBuf, String>, String> {
    let mut plan = Plan::new();
    let root = std::fs::metadata(local).map_err(|e| format!("{}: {e}", local.display()))?;
    if !root.is_dir() {
        plan.file(local.to_path_buf(), remote.to_string(), root.len());
        return Ok(plan);
    }
    let mut stack = vec![(local.to_path_buf(), remote.to_string())];
    while let Some((ldir, rdir)) = stack.pop() {
        plan.dirs.push(rdir.clone());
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
                    Ok(m) if m.is_file() => plan.file(lpath, rpath, m.len()),
                    _ => continue,
                }
            } else if ft.is_dir() {
                stack.push((lpath, rpath));
            } else if ft.is_file() {
                let size = e.metadata().map(|m| m.len()).unwrap_or(0);
                plan.file(lpath, rpath, size);
            }
        }
    }
    Ok(plan)
}

async fn download_file(
    s: &SftpSession,
    remote: &str,
    local: &Path,
    guard: &TransferGuard<'_>,
    prog: &mut Progress,
    buf: &mut [u8],
) -> Result<(), CopyErr> {
    let mut src = s.open(remote.to_string()).await.map_err(|e| format!("{remote}: {e}"))?;
    let mut dst = tokio::fs::File::create(local).await.map_err(|e| format!("{}: {e}", local.display()))?;
    let res: Result<(), CopyErr> = async {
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
    drop(dst);
    if res.is_err() {
        let _ = tokio::fs::remove_file(local).await;
    }
    res
}

async fn upload_file(
    s: &SftpSession,
    local: &Path,
    remote: &str,
    guard: &TransferGuard<'_>,
    prog: &mut Progress,
    buf: &mut [u8],
) -> Result<(), CopyErr> {
    let mut src = tokio::fs::File::open(local).await.map_err(|e| format!("{}: {e}", local.display()))?;
    let mut dst = s.create(remote.to_string()).await.map_err(|e| format!("{remote}: {e}"))?;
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
    if res.is_err() {
        drop(dst); // closes the handle (fire-and-forget) before removing
        let _ = s.remove_file(remote.to_string()).await;
    }
    res
}

fn finish(res: Result<(), CopyErr>) -> Result<(), String> {
    match res {
        Ok(()) => Ok(()),
        Err(CopyErr::Cancelled) => Err(CANCELLED.into()),
        Err(CopyErr::Failed(e)) => Err(e),
    }
}

#[tauri::command]
pub async fn sftp_download(
    st: State<'_, SftpState>,
    sftp_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    on_progress: Channel<TransferProgress>,
) -> Result<(), String> {
    let s = st.get(&sftp_id)?;
    let guard = TransferGuard::new(&st, &transfer_id);
    let local_root = PathBuf::from(&local_path);
    let plan = plan_download(&s, &remote_path, &local_root).await?;
    let mut prog = Progress::new(on_progress, &transfer_id, plan.total);

    let res: Result<(), CopyErr> = async {
        for d in &plan.dirs {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            tokio::fs::create_dir_all(d).await.map_err(|e| format!("{}: {e}", d.display()))?;
        }
        let mut buf = vec![0u8; CHUNK];
        for (src, dst, _) in &plan.files {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            if let Some(parent) = dst.parent() {
                if !parent.as_os_str().is_empty() {
                    tokio::fs::create_dir_all(parent).await.map_err(|e| format!("{}: {e}", parent.display()))?;
                }
            }
            prog.file(posix_basename(src));
            download_file(&s, src, dst, &guard, &mut prog, &mut buf).await?;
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
pub async fn sftp_upload(
    st: State<'_, SftpState>,
    sftp_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    on_progress: Channel<TransferProgress>,
) -> Result<(), String> {
    let s = st.get(&sftp_id)?;
    let guard = TransferGuard::new(&st, &transfer_id);
    let local_root = PathBuf::from(&local_path);
    let remote_root = remote_path.clone();
    let plan = tokio::task::spawn_blocking(move || plan_upload_blocking(&local_root, &remote_root))
        .await
        .map_err(es)??;
    let mut prog = Progress::new(on_progress, &transfer_id, plan.total);

    let res: Result<(), CopyErr> = async {
        for d in &plan.dirs {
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
        for (src, dst, _) in &plan.files {
            if guard.cancelled() {
                return Err(CopyErr::Cancelled);
            }
            let name = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            prog.file(&name);
            upload_file(&s, src, dst, &guard, &mut prog, &mut buf).await?;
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
        let a = FileAttributes { uid: Some(1000), gid: Some(100), ..Default::default() };
        assert_eq!(owner_of(&a), (Some("1000".into()), Some("100".into())));
        let b = FileAttributes { uid: Some(0), user: Some("root".into()), gid: Some(0), group: Some("wheel".into()), ..Default::default() };
        assert_eq!(owner_of(&b), (Some("root".into()), Some("wheel".into())));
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
