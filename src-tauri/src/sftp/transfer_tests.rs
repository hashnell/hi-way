//! Transfers against a small SFTP server that lives in memory and can be told to misbehave.
//! What matters here: whatever goes wrong, the file that was there before is still there.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Packet, SftpHandle, Status, StatusCode, Version,
};
use tauri::ipc::Channel;

use super::*;

const FILE: u32 = 0o100000;
const LINK: u32 = 0o120000;
const DIR: u32 = 0o040000;
/// who the client is logged in as
const ME: (u32, u32) = (1000, 1000);

#[derive(Clone, Debug, PartialEq)]
struct Node {
    data: Vec<u8>,
    mode: u32,
    owner: (u32, u32),
}

#[derive(Default)]
struct Disk {
    nodes: BTreeMap<String, Node>,
    no_posix_rename: bool,
    /// no new files can be made
    locked_folder: bool,
    /// a file takes this many bytes, then writing fails
    full_after: Option<usize>,
    /// a file gives this many bytes, then reading fails
    unreadable_after: Option<u64>,
    /// how many new files were made
    made: usize,
    /// a plain rename of the finished upload fails
    part_is_stuck: bool,
}

impl Disk {
    fn put(&mut self, path: &str, data: &[u8], mode: u32, owner: (u32, u32)) {
        self.nodes.insert(path.into(), Node { data: data.into(), mode, owner });
    }
    fn resolve(&self, path: &str) -> String {
        match self.nodes.get(path) {
            Some(n) if n.mode & 0o170000 == LINK => String::from_utf8(n.data.clone()).unwrap(),
            _ => path.to_string(),
        }
    }
    fn attrs(&self, path: &str) -> Result<FileAttributes, StatusCode> {
        let n = self.nodes.get(path).ok_or(StatusCode::NoSuchFile)?;
        Ok(FileAttributes {
            size: Some(n.data.len() as u64),
            permissions: Some(n.mode),
            uid: Some(n.owner.0),
            gid: Some(n.owner.1),
            ..FileAttributes::empty()
        })
    }
}

struct Fake {
    disk: Arc<Mutex<Disk>>,
    /// handle → path; a listing is handed out once
    open: HashMap<String, (String, bool)>,
}

fn ok(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: "Ok".into(), language_tag: "en-US".into() }
}

fn handle_name(h: &SftpHandle) -> String {
    String::from_utf8_lossy(h.as_bytes()).into_owned()
}

impl russh_sftp::server::Handler for Fake {
    type Error = StatusCode;

    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn init(&mut self, _: u32, _: HashMap<String, String>) -> Result<Version, StatusCode> {
        let mut v = Version::new();
        if !self.disk.lock().unwrap().no_posix_rename {
            v.extensions.insert("posix-rename@openssh.com".into(), "1".into());
        }
        Ok(v)
    }

    async fn open(&mut self, id: u32, path: String, flags: OpenFlags, attrs: FileAttributes) -> Result<Handle, StatusCode> {
        let mut d = self.disk.lock().unwrap();
        if flags.contains(OpenFlags::EXCLUDE) && d.nodes.contains_key(&path) {
            return Err(StatusCode::Failure);
        }
        let path = d.resolve(&path);
        if !d.nodes.contains_key(&path) {
            if !flags.contains(OpenFlags::CREATE) {
                return Err(StatusCode::NoSuchFile);
            }
            if d.locked_folder {
                return Err(StatusCode::PermissionDenied);
            }
            let mode = attrs.permissions.unwrap_or(0o666) & 0o777 & !0o022; // umask 022
            d.put(&path, b"", FILE | mode, ME);
            d.made += 1;
        } else if flags.contains(OpenFlags::WRITE) && d.nodes[&path].mode & 0o222 == 0 {
            return Err(StatusCode::PermissionDenied);
        } else if flags.contains(OpenFlags::TRUNCATE) {
            d.nodes.get_mut(&path).unwrap().data.clear();
        }
        let h = format!("h{}", self.open.len());
        self.open.insert(h.clone(), (path, false));
        Ok(Handle { id, handle: h.into() })
    }

    async fn close(&mut self, id: u32, _: SftpHandle) -> Result<Status, StatusCode> {
        Ok(ok(id))
    }

    async fn write(&mut self, id: u32, h: SftpHandle, offset: u64, data: Vec<u8>) -> Result<Status, StatusCode> {
        let path = &self.open[&handle_name(&h)].0;
        let mut d = self.disk.lock().unwrap();
        let end = offset as usize + data.len();
        if d.full_after.is_some_and(|max| end > max) {
            return Err(StatusCode::Failure);
        }
        let n = d.nodes.get_mut(path).ok_or(StatusCode::Failure)?;
        n.data.resize(n.data.len().max(end), 0);
        n.data[offset as usize..end].copy_from_slice(&data);
        n.mode &= !0o6000; // as Linux does
        Ok(ok(id))
    }

    async fn read(&mut self, id: u32, h: SftpHandle, offset: u64, len: u32) -> Result<Data, StatusCode> {
        let path = &self.open[&handle_name(&h)].0;
        let d = self.disk.lock().unwrap();
        if d.unreadable_after.is_some_and(|max| offset >= max) {
            return Err(StatusCode::Failure);
        }
        let all = &d.nodes[path].data;
        let from = (offset as usize).min(all.len());
        let to = (from + len as usize).min(all.len());
        if from == to { Err(StatusCode::Eof) } else { Ok(Data { id, data: all[from..to].to_vec() }) }
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        Ok(Attrs { id, attrs: self.disk.lock().unwrap().attrs(&path)? })
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        let d = self.disk.lock().unwrap();
        Ok(Attrs { id, attrs: d.attrs(&d.resolve(&path))? })
    }

    async fn setstat(&mut self, id: u32, path: String, a: FileAttributes) -> Result<Status, StatusCode> {
        let mut d = self.disk.lock().unwrap();
        let n = d.nodes.get_mut(&path).ok_or(StatusCode::NoSuchFile)?;
        if let (Some(u), Some(g)) = (a.uid, a.gid) {
            if (u, g) != n.owner {
                return Err(StatusCode::PermissionDenied); // only root may
            }
        }
        if let Some(m) = a.permissions {
            n.mode = n.mode & 0o170000 | m & 0o7777;
        }
        Ok(ok(id))
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, StatusCode> {
        Ok(Name { id, files: vec![File::dummy(self.disk.lock().unwrap().resolve(&path))] })
    }

    async fn remove(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
        self.disk.lock().unwrap().nodes.remove(&path).map(|_| ok(id)).ok_or(StatusCode::NoSuchFile)
    }

    async fn rename(&mut self, id: u32, from: String, to: String) -> Result<Status, StatusCode> {
        let mut d = self.disk.lock().unwrap();
        if d.nodes.contains_key(&to) || (d.part_is_stuck && from.ends_with(".part")) {
            return Err(StatusCode::Failure);
        }
        let n = d.nodes.remove(&from).ok_or(StatusCode::NoSuchFile)?;
        d.nodes.insert(to.clone(), n);
        // what is in a folder goes with it
        let inside: Vec<String> = d.nodes.keys().filter(|p| p.starts_with(&format!("{from}/"))).cloned().collect();
        for p in inside {
            let n = d.nodes.remove(&p).unwrap();
            d.nodes.insert(format!("{to}{}", &p[from.len()..]), n);
        }
        Ok(ok(id))
    }

    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
        let mut d = self.disk.lock().unwrap();
        if d.nodes.keys().any(|p| p.starts_with(&format!("{path}/"))) {
            return Err(StatusCode::Failure);
        }
        d.nodes.remove(&path).map(|_| ok(id)).ok_or(StatusCode::NoSuchFile)
    }

    async fn extended(&mut self, id: u32, request: String, data: Vec<u8>) -> Result<Packet, StatusCode> {
        assert_eq!(request, "posix-rename@openssh.com");
        let len = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
        let from = String::from_utf8(data[4..4 + len].to_vec()).unwrap();
        let to = String::from_utf8(data[8 + len..].to_vec()).unwrap();
        let mut d = self.disk.lock().unwrap();
        let n = d.nodes.remove(&from).ok_or(StatusCode::NoSuchFile)?;
        d.nodes.insert(to, n);
        Ok(Packet::Status(ok(id)))
    }

    async fn mkdir(&mut self, id: u32, path: String, _: FileAttributes) -> Result<Status, StatusCode> {
        let mut d = self.disk.lock().unwrap();
        if d.nodes.contains_key(&path) {
            return Err(StatusCode::Failure);
        }
        d.put(&path, b"", DIR | 0o755, ME);
        Ok(ok(id))
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
        let h = format!("h{}", self.open.len());
        self.open.insert(h.clone(), (path, true));
        Ok(Handle { id, handle: h.into() })
    }

    async fn readdir(&mut self, id: u32, h: SftpHandle) -> Result<Name, StatusCode> {
        let (path, unread) = self.open.get_mut(&handle_name(&h)).unwrap();
        if !std::mem::take(unread) {
            return Err(StatusCode::Eof);
        }
        let d = self.disk.lock().unwrap();
        let prefix = format!("{path}/");
        let names = d.nodes.keys().filter_map(|p| p.strip_prefix(&prefix)).filter(|n| !n.contains('/'));
        let files: Vec<File> = names.map(|n| File::new(n.to_string(), d.attrs(&format!("{prefix}{n}")).unwrap())).collect();
        if files.is_empty() { Err(StatusCode::Eof) } else { Ok(Name { id, files }) }
    }
}

/// One server, one client and a folder on this PC.
struct Rig {
    disk: Arc<Mutex<Disk>>,
    s: SftpSession,
    dir: PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const TARGET: &str = "/srv/app.conf";
const OLD: &[u8] = b"the old contents, quite a bit longer than the new";
const NEW: &[u8] = b"the new contents";

fn replace(overwrite: bool) -> Existing {
    if overwrite { Existing::Replace } else { Existing::Keep }
}

impl Rig {
    async fn new(setup: impl FnOnce(&mut Disk)) -> Rig {
        let mut disk = Disk::default();
        setup(&mut disk);
        let disk = Arc::new(Mutex::new(disk));
        let (a, b) = tokio::io::duplex(1 << 20);
        let server = Fake { disk: disk.clone(), open: HashMap::new() };
        tokio::spawn(async move { russh_sftp::server::run(b, server).await });
        let dir = std::env::temp_dir().join(format!("hiway-transfer-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Rig { disk, s: SftpSession::new(a).await.unwrap(), dir }
    }

    async fn up(&self, overwrite: bool, cancelled: bool) -> Result<(), String> {
        self.up_onto(replace(overwrite), cancelled).await
    }

    async fn up_onto(&self, existing: Existing, cancelled: bool) -> Result<(), String> {
        let local = self.dir.join("app.conf");
        std::fs::write(&local, NEW).unwrap();
        let st = SftpState::default();
        let guard = TransferGuard::new(&st, "t");
        guard.flag.store(cancelled, Ordering::Relaxed);
        let mut prog = Progress::new(Channel::new(|_| Ok(())), "t", 0);
        finish(upload_file(&self.s, &local, TARGET, existing, &guard, &mut prog, &mut vec![0; CHUNK]).await)
    }

    async fn down(&self, remote: &str, name: &str, overwrite: bool) -> Result<Downloaded, String> {
        let st = SftpState::default();
        let guard = TransferGuard::new(&st, "t");
        download(&self.s, remote, &self.dir.join(name), overwrite, &guard, Channel::new(|_| Ok(()))).await
    }

    fn node(&self, path: &str) -> Node {
        self.disk.lock().unwrap().nodes.get(path).cloned().unwrap_or_else(|| panic!("{path} is gone"))
    }

    fn paths(&self) -> Vec<String> {
        self.disk.lock().unwrap().nodes.keys().cloned().collect()
    }

    fn local_names(&self, sub: &str) -> Vec<String> {
        let mut v: Vec<String> =
            std::fs::read_dir(self.dir.join(sub)).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        v.sort();
        v
    }
}

fn existing(mode: u32, owner: (u32, u32)) -> impl FnOnce(&mut Disk) {
    move |d| d.put(TARGET, OLD, FILE | mode, owner)
}

#[tokio::test]
async fn a_new_file_is_uploaded_and_a_broken_one_removed() {
    let r = Rig::new(|_| {}).await;
    r.up(false, false).await.unwrap();
    assert_eq!(r.node(TARGET).data, NEW);
    assert_eq!(r.paths(), [TARGET]);

    let r = Rig::new(|d| d.full_after = Some(4)).await;
    r.up(false, false).await.unwrap_err();
    assert!(r.paths().is_empty(), "{:?}", r.paths());
}

#[tokio::test]
async fn replacing_a_file_keeps_its_owner_and_permissions() {
    for no_posix_rename in [false, true] {
        for mode in [0o644, 0o664, 0o600, 0o755, 0o4755, 0o444] {
            let r = Rig::new(|d| {
                existing(mode, ME)(d);
                d.no_posix_rename = no_posix_rename;
            })
            .await;
            r.up(true, false).await.unwrap();
            assert_eq!(r.node(TARGET), Node { data: NEW.into(), mode: FILE | mode, owner: ME }, "{mode:o}");
            assert_eq!(r.paths(), [TARGET], "nothing left behind");
        }
    }
}

#[tokio::test]
async fn a_failed_or_cancelled_upload_leaves_the_file_on_the_server_alone() {
    for (what, cancelled, breaks) in [
        ("disk full", false, (|d: &mut Disk| d.full_after = Some(4)) as fn(&mut Disk)),
        ("cancelled", true, |_| {}),
        ("cannot be renamed", false, |d| (d.no_posix_rename, d.part_is_stuck) = (true, true)),
    ] {
        let r = Rig::new(|d| {
            existing(0o640, ME)(d);
            breaks(d);
        })
        .await;
        let e = r.up(true, cancelled).await.unwrap_err();
        assert_eq!(e == CANCELLED, cancelled, "{what}: {e}");
        assert_eq!(r.node(TARGET), Node { data: OLD.into(), mode: FILE | 0o640, owner: ME }, "{what}");
        assert_eq!(r.paths(), [TARGET], "{what}: nothing left behind");
    }
}

#[tokio::test]
async fn an_upload_replaces_nothing_unasked() {
    let r = Rig::new(existing(0o644, ME)).await;
    let e = r.up(false, false).await.unwrap_err();
    assert!(e.contains("already exists"), "{e}");
    assert_eq!(r.node(TARGET).data, OLD);

    // a folder: refused as a whole
    let r = Rig::new(|d| d.put("/srv/dir", b"", DIR | 0o755, ME)).await;
    let src = r.dir.join("dir");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(src.join("a"), b"x").unwrap();
    let st = SftpState::default();
    let guard = TransferGuard::new(&st, "t");
    let go = |overwrite| upload(&r.s, &src, "/srv/dir", replace(overwrite), &guard, Channel::new(|_| Ok(())));
    assert!(go(false).await.unwrap_err().contains("already exists"));
    assert_eq!(r.paths(), ["/srv/dir"]);
    go(true).await.unwrap();
    assert_eq!(r.node("/srv/dir/a").data, b"x");
}

#[tokio::test]
async fn files_that_cannot_be_replaced_are_overwritten_in_place() {
    let cases: [(&str, u32, (u32, u32), bool); 3] = [
        ("folder not writable", FILE | 0o664, ME, true),
        ("someone else's file", FILE | 0o666, (0, 0), false),
        ("not a regular file", 0o020666, ME, false),
    ];
    for (what, mode, owner, locked) in cases {
        let setup = |full: Option<usize>| {
            move |d: &mut Disk| {
                d.put(TARGET, OLD, mode, owner);
                (d.locked_folder, d.full_after) = (locked, full);
            }
        };
        let r = Rig::new(setup(None)).await;
        r.up(true, false).await.unwrap();
        assert_eq!(r.node(TARGET), Node { data: NEW.into(), mode, owner }, "{what}");
        assert_eq!(r.paths(), [TARGET], "{what}: nothing left behind");

        // when that breaks off, the user is told and the file is not deleted on top of it
        let r = Rig::new(setup(Some(4))).await;
        let e = r.up(true, false).await.unwrap_err();
        assert!(e.contains("is now incomplete"), "{what}: {e}");
        assert_eq!(r.paths(), [TARGET], "{what}");
        let e = Rig::new(setup(None)).await.up(true, true).await.unwrap_err();
        assert!(e.contains("is now incomplete") && !e.contains(CANCELLED), "{what}: {e}");
    }
}

/// A server that has its log open goes on writing to that very file, so it must stay the one there.
#[tokio::test]
async fn an_edited_file_is_written_into_not_replaced() {
    let made = |r: &Rig| r.disk.lock().unwrap().made;
    let (mode, owner) = (FILE | 0o640, (0, 5005));
    let r = Rig::new(existing(mode, owner)).await;
    r.up_onto(Existing::Rewrite, false).await.unwrap();
    assert_eq!(r.node(TARGET), Node { data: NEW.into(), mode, owner });
    assert_eq!((made(&r), r.paths()), (0, vec![TARGET.to_string()]));

    // an ordinary upload does replace it
    let r = Rig::new(existing(FILE | 0o640, ME)).await;
    r.up(true, false).await.unwrap();
    assert_eq!(made(&r), 1);

    // one that may not be written to is replaced after all, and keeps its permissions
    let r = Rig::new(existing(FILE | 0o444, ME)).await;
    r.up_onto(Existing::Rewrite, false).await.unwrap();
    assert_eq!(r.node(TARGET), Node { data: NEW.into(), mode: FILE | 0o444, owner: ME });
    assert_eq!((made(&r), r.paths()), (1, vec![TARGET.to_string()]));

    // through a link: the file it leads to
    let r = Rig::new(|d| {
        d.put(TARGET, b"/var/log/real.log", LINK | 0o777, ME);
        d.put("/var/log/real.log", OLD, FILE | 0o644, ME);
    })
    .await;
    r.up_onto(Existing::Rewrite, false).await.unwrap();
    assert_eq!((made(&r), r.node("/var/log/real.log").data), (0, NEW.to_vec()));
    assert_eq!(r.node(TARGET).mode, LINK | 0o777);

    // deleted on the server meanwhile: made anew
    let r = Rig::new(|_| {}).await;
    r.up_onto(Existing::Rewrite, false).await.unwrap();
    assert_eq!(r.node(TARGET).data, NEW);
}

#[tokio::test]
async fn an_upload_onto_a_link_replaces_what_it_leads_to() {
    let r = Rig::new(|d| {
        d.put(TARGET, b"/etc/real.conf", LINK | 0o777, ME);
        d.put("/etc/real.conf", OLD, FILE | 0o644, ME);
    })
    .await;
    r.up(true, false).await.unwrap();
    assert_eq!(r.node(TARGET).data, b"/etc/real.conf", "still a link");
    assert_eq!(r.node("/etc/real.conf").data, NEW);
    assert_eq!(r.paths(), ["/etc/real.conf", TARGET]);
}

#[tokio::test]
async fn a_failed_download_leaves_the_local_file_alone() {
    let big = vec![7u8; 3 * CHUNK];
    let r = Rig::new(|d| {
        d.put("/f", &big, FILE | 0o644, ME);
        d.unreadable_after = Some(CHUNK as u64);
    })
    .await;
    std::fs::write(r.dir.join("f"), OLD).unwrap();
    r.down("/f", "f", true).await.unwrap_err();
    assert_eq!(std::fs::read(r.dir.join("f")).unwrap(), OLD);
    assert_eq!(r.local_names(""), ["f"], "nothing left behind");

    r.disk.lock().unwrap().unreadable_after = None;
    let e = r.down("/f", "f", false).await.unwrap_err();
    assert!(e.contains("already exists"), "{e}");
    assert_eq!(std::fs::read(r.dir.join("f")).unwrap(), OLD);
    r.down("/f", "f", true).await.unwrap();
    assert_eq!(std::fs::read(r.dir.join("f")).unwrap(), big);
    assert_eq!(r.local_names(""), ["f"]);
}

#[tokio::test]
async fn files_that_would_become_one_here_all_arrive() {
    let r = Rig::new(|d| {
        d.put("/p", b"", DIR | 0o755, ME);
        d.put("/p/Sub", b"", DIR | 0o755, ME);
        d.put("/p/sub", b"", DIR | 0o755, ME);
        for f in ["a:b", "a_b", "plain", "Sub/x", "sub/x"] {
            d.put(&format!("/p/{f}"), f.as_bytes(), FILE | 0o644, ME);
        }
    })
    .await;
    let done = r.down("/p", "p", false).await.unwrap();
    let read = |n: &str| String::from_utf8(std::fs::read(r.dir.join("p").join(n)).unwrap()).unwrap();
    assert_eq!((read("a_b"), read("a_b (2)"), read("plain")), ("a:b".into(), "a_b".into(), "plain".into()));
    if cfg!(any(windows, target_os = "macos")) {
        assert_eq!(done, Downloaded { renamed: 2 });
        assert_eq!((read("Sub/x"), read("sub (2)/x")), ("Sub/x".into(), "sub/x".into()));
    }
}

#[tokio::test]
async fn a_download_does_not_replace_a_file_that_appeared_meanwhile() {
    let r = Rig::new(|_| {}).await;
    let (part, target) = (r.dir.join("p"), r.dir.join("t"));
    std::fs::write(&part, NEW).unwrap();
    std::fs::write(&target, OLD).unwrap();
    assert!(put_in_place(&part, &target, false).await.is_err());
    assert_eq!(std::fs::read(&target).unwrap(), OLD);
    put_in_place(&part, &target, true).await.unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), NEW);
}

/// The same against OpenSSH's own server program, e.g. from Git Bash:
/// `HIWAY_SFTP_SERVER=$(cygpath -w /usr/lib/ssh/sftp-server.exe) cargo test --lib real_server -- --ignored`
#[tokio::test]
#[ignore = "needs HIWAY_SFTP_SERVER = path of OpenSSH's sftp-server"]
async fn real_server_replaces_files_whole() {
    let exe = std::env::var("HIWAY_SFTP_SERVER").expect("HIWAY_SFTP_SERVER");
    let dir = std::env::temp_dir().join(format!("hiway-transfer-{}", uuid::Uuid::new_v4()));
    let remote_dir = dir.join("remote");
    std::fs::create_dir_all(&remote_dir).unwrap();
    let mut server = tokio::process::Command::new(exe)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pipe = tokio::io::join(server.stdout.take().unwrap(), server.stdin.take().unwrap());
    let s = SftpSession::new(pipe).await.unwrap();
    // C:\x\y → /c/x/y for the Git / MSYS build
    let at = |name: &str| {
        let p = remote_dir.join(name).to_string_lossy().replace('\\', "/");
        match p.split_once(":/") {
            Some((drive, rest)) => format!("/{}/{rest}", drive.to_lowercase()),
            None => p,
        }
    };
    // a program has its log open while that is emptied in the editor: what it writes next shows
    {
        use std::io::Write;
        let path = remote_dir.join("error.log");
        std::fs::write(&path, OLD).unwrap();
        let mut log = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        let empty = dir.join("error.log");
        std::fs::write(&empty, b"").unwrap();
        let st = SftpState::default();
        let guard = TransferGuard::new(&st, "log");
        upload(&s, &empty, &at("error.log"), Existing::Rewrite, &guard, Channel::new(|_| Ok(()))).await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"");
        log.write_all(b"next line").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"next line");
        drop(log);
        std::fs::remove_file(&path).unwrap();
    }
    let names = || {
        let mut v: Vec<_> = std::fs::read_dir(&remote_dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        v.sort();
        v
    };
    let local = dir.join("local");
    std::fs::write(&local, NEW).unwrap();
    let st = SftpState::default();
    let go = |name: &str, overwrite, cancel: bool| {
        let (to, st, s, local) = (at(name), &st, &s, &local);
        async move {
            let guard = TransferGuard::new(st, &to);
            guard.flag.store(cancel, Ordering::Relaxed);
            upload(s, local, &to, replace(overwrite), &guard, Channel::new(|_| Ok(()))).await
        }
    };

    go("new", false, false).await.unwrap();
    assert_eq!(std::fs::read(remote_dir.join("new")).unwrap(), NEW);

    std::fs::write(remote_dir.join("old"), OLD).unwrap();
    assert!(go("old", false, false).await.unwrap_err().contains("already exists"));
    assert_eq!(go("old", true, true).await.unwrap_err(), CANCELLED);
    assert_eq!(std::fs::read(remote_dir.join("old")).unwrap(), OLD);
    let old = s.metadata(at("old")).await.unwrap();
    // which way the upload goes, not only how it ends
    let d = open_dest(&s, &at("old"), Existing::Replace).await.unwrap();
    let DestKind::Beside { part, .. } = d.kind else { panic!("would be overwritten in place") };
    drop(d.file);
    s.remove_file(part).await.unwrap();
    go("old", true, false).await.unwrap();
    assert_eq!(std::fs::read(remote_dir.join("old")).unwrap(), NEW);
    let new = s.metadata(at("old")).await.unwrap();
    assert_eq!((new.permissions, new.uid, new.gid), (old.permissions, old.uid, old.gid));
    assert_eq!(names(), ["new", "old"], "nothing left behind");
    drop(s);
    let _ = server.wait().await;
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn every_item_of_a_folder_gets_its_own_name() {
    let names = |v: &[(&str, bool)]| distinct_names(&v.iter().map(|(n, d)| (n.to_string(), *d)).collect::<Vec<_>>());
    assert_eq!(names(&[("a.txt", false), ("b.txt", false)]), ["a.txt", "b.txt"]);
    assert_eq!(names(&[("x_y.txt", false), ("x_y.txt", false), ("x_y.txt", false)]), ["x_y.txt", "x_y (2).txt", "x_y (3).txt"]);
    assert_eq!(names(&[("v1.2", true), ("v1.2", true), (".env", false), (".env", false)]), ["v1.2", "v1.2 (2)", ".env", ".env (2)"]);
    // a name that is really there is not taken by a renamed one, whichever comes first
    assert_eq!(names(&[("f", false), ("f", false), ("f (2)", false)]), ["f", "f (3)", "f (2)"]);
    if cfg!(any(windows, target_os = "macos")) {
        assert_eq!(names(&[("README", false), ("readme", false), ("ReadMe", false)]), ["README", "readme (2)", "ReadMe (3)"]);
        assert_eq!(names(&[("ÄB", false), ("äb", false)]), ["ÄB", "äb (2)"]);
    }
}

// ───────────────────────── new files, archives ─────────────────────────

use super::archive::for_tests::{Answer, compress_with, extract_with};

#[tokio::test]
async fn a_new_file_is_empty_and_replaces_nothing() {
    let r = Rig::new(|d| d.put("/srv/there", b"data", FILE | 0o644, ME)).await;
    create_empty(&r.s, "/srv/new").await.unwrap();
    assert_eq!(r.node("/srv/new").data, b"");
    let e = create_empty(&r.s, "/srv/there").await.unwrap_err();
    assert!(e.contains("already exists"), "{e}");
    assert_eq!(r.node("/srv/there").data, b"data");
    let r = Rig::new(|d| d.locked_folder = true).await;
    let e = create_empty(&r.s, "/srv/new").await.unwrap_err();
    assert!(!e.contains("already exists"), "{e}");
}

/// Plays the server's tar: `files` (name, or `name/` for a folder) appear where it was told to extract to.
fn unpacks(r: &Rig, files: &[&str], status: u32) -> impl FnOnce(&'static str, Vec<String>) -> std::future::Ready<Answer> {
    let disk = r.disk.clone();
    let files: Vec<String> = files.iter().map(|f| f.to_string()).collect();
    move |_, lines| {
        let mut d = disk.lock().unwrap();
        for f in files {
            let path = format!("{}/{}", lines[2], f.trim_end_matches('/'));
            d.put(&path, b"new", if f.ends_with('/') { DIR | 0o755 } else { FILE | 0o644 }, ME);
        }
        std::future::ready(Ok((Some(status), "tar: trouble".into())))
    }
}

#[tokio::test]
async fn an_archive_is_extracted_without_replacing_anything() {
    let start = |d: &mut Disk| {
        for (p, mode) in [("/w", DIR), ("/w/site.tar.gz", FILE), ("/w/index.html", FILE), ("/w/site", DIR), ("/w/site/old", FILE)] {
            d.put(p, b"old", mode | 0o755, ME);
        }
    };
    let before = ["/w", "/w/index.html", "/w/site", "/w/site.tar.gz", "/w/site/old"].map(String::from).to_vec();
    let with = |more: &[&str]| {
        let mut v = before.clone();
        v.extend(more.iter().map(|m| m.to_string()));
        v.sort();
        v
    };
    for (files, here, path, clashes, added) in [
        // nothing in the way
        (&["a", "b/", "b/c"][..], true, "/w", 0, &["/w/a", "/w/b", "/w/b/c"][..]),
        (&["a"], true, "/w/a", 0, &["/w/a"]),
        // one name is taken: all of it goes into a folder of its own, whose name is taken too
        (&["a", "index.html"], true, "/w/site (2)", 1, &["/w/site (2)", "/w/site (2)/a", "/w/site (2)/index.html"]),
        // into a folder; one that is in the archive already is not put into another
        (&["a", "b"], false, "/w/site (2)", 0, &["/w/site (2)", "/w/site (2)/a", "/w/site (2)/b"]),
        (&["site/", "site/x"], false, "/w/site (2)", 0, &["/w/site (2)", "/w/site (2)/x"]),
        (&["site"], false, "/w/site (2)", 0, &["/w/site (2)", "/w/site (2)/site"]),
    ] {
        let r = Rig::new(start).await;
        let got = extract_with(&r.s, "/w/site.tar.gz", here, unpacks(&r, files, 0)).await.unwrap();
        assert_eq!(got, (path.to_string(), clashes), "{files:?}");
        assert_eq!(r.paths(), with(added), "{files:?}");
        assert_eq!(r.node("/w/index.html").data, b"old", "{files:?}");
    }
    // whatever goes wrong, nothing is left behind
    for (files, status, want) in [(&["a", "b/", "b/c"][..], 2, "tar: trouble"), (&["a"], 127, "not installed"), (&[], 0, "empty")] {
        let r = Rig::new(start).await;
        let e = extract_with(&r.s, "/w/site.tar.gz", true, unpacks(&r, files, status)).await.unwrap_err();
        assert!(e.contains(want), "{e}");
        assert_eq!(r.paths(), before, "{want}");
    }
    let r = Rig::new(start).await;
    let e = extract_with(&r.s, "/w/site.tar.gz", true, async |_, _| Err(CANCELLED.into())).await.unwrap_err();
    assert_eq!((e.as_str(), r.paths()), (CANCELLED, before.clone()));
}

#[tokio::test]
async fn names_that_could_mean_something_else_are_refused() {
    let r = Rig::new(|d| d.put("/w", b"", DIR | 0o755, ME)).await;
    let never = async |_: &'static str, _: Vec<String>| -> Answer { panic!("a command was run") };
    for path in ["/w/notes.txt", "/w/a[1].zip", "/w/a*.zip", "/w/a\nb.tar"] {
        extract_with(&r.s, path, true, never).await.unwrap_err();
    }
    for (names, name) in [(&["a"][..], "x.rar"), (&["a\nb"], "x.zip"), (&["../a"], "x.zip"), (&[".."], "x.zip"), (&["a"], "b/x.zip")] {
        compress_with(&r.s, "/w", names, name, never).await.unwrap_err();
    }
    assert_eq!(r.paths(), ["/w"]);
}

#[tokio::test]
async fn an_archive_appears_only_when_it_is_complete() {
    let packs = |r: &Rig, status: u32| {
        let disk = r.disk.clone();
        async move |_: &'static str, lines: Vec<String>| -> Answer {
            assert_eq!(lines[0], "tgz");
            assert!(lines[2].starts_with("/w/.hiway-") && lines[2].ends_with(".tar.gz"), "{}", lines[2]);
            assert_eq!(lines[3..], ["a", "-b"]);
            disk.lock().unwrap().put(&lines[2], b"zipped", FILE | 0o644, ME);
            Ok((Some(status), "tar: trouble".into()))
        }
    };
    let start = |d: &mut Disk| d.put("/w/taken.tar.gz", b"old", FILE | 0o644, ME);
    for (status, changed) in [(0, false), (3, true)] {
        let r = Rig::new(start).await;
        let got = compress_with(&r.s, "/w", &["a", "-b"], "new.tar.gz", packs(&r, status)).await.unwrap();
        assert_eq!(got, ("/w/new.tar.gz".into(), changed));
        assert_eq!(r.paths(), ["/w/new.tar.gz", "/w/taken.tar.gz"]);
    }
    let r = Rig::new(start).await;
    let e = compress_with(&r.s, "/w", &["a", "-b"], "new.tar.gz", packs(&r, 2)).await.unwrap_err();
    assert!(e.contains("trouble"), "{e}");
    let e = compress_with(&r.s, "/w", &["a", "-b"], "taken.tar.gz", packs(&r, 0)).await.unwrap_err();
    assert!(e.contains("already exists"), "{e}");
    assert_eq!(r.paths(), ["/w/taken.tar.gz"], "nothing left behind");
    assert_eq!(r.node("/w/taken.tar.gz").data, b"old");
}

/// The scripts themselves, in a real shell with real tools, next to a real SFTP server.
/// `HIWAY_SFTP_SERVER=$(cygpath -w /usr/lib/ssh/sftp-server.exe) HIWAY_SH=$(cygpath -w /usr/bin/sh.exe) cargo test --lib real_archives -- --ignored`
#[tokio::test]
#[ignore = "needs HIWAY_SFTP_SERVER and HIWAY_SH = a Unix shell with tar, gzip and unzip"]
async fn real_archives_are_made_and_extracted() {
    let sh = std::env::var("HIWAY_SH").expect("HIWAY_SH");
    let dir = std::env::temp_dir().join(format!("hiway-archive-{}", uuid::Uuid::new_v4()));
    // a folder name that a shell or tar would trip over
    let w = dir.join("it's $(here) 100%");
    std::fs::create_dir_all(w.join("sub dir/deep")).unwrap();
    std::fs::write(w.join("sub dir/deep/größe.txt"), b"deep").unwrap();
    std::fs::write(w.join("-rf"), b"dash").unwrap();
    std::fs::write(w.join("@list"), b"at").unwrap();
    std::fs::write(w.join("$HOME;ls"), b"dollar").unwrap();
    let mut server = tokio::process::Command::new(std::env::var("HIWAY_SFTP_SERVER").expect("HIWAY_SFTP_SERVER"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pipe = tokio::io::join(server.stdout.take().unwrap(), server.stdin.take().unwrap());
    let s = SftpSession::new(pipe).await.unwrap();
    let posix = |p: &Path| {
        let p = p.to_string_lossy().replace('\\', "/");
        let (drive, rest) = p.split_once(":/").unwrap();
        format!("/{}/{rest}", drive.to_lowercase())
    };
    let at = posix(&w);
    let run = async |script: &'static str, lines: Vec<String>| -> Answer {
        use tokio::io::AsyncWriteExt;
        // as sshd does it: the login shell gets the command line, which starts sh
        let mut c = tokio::process::Command::new(&sh)
            .args(["-c", &format!("sh -c '{script}'")])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        c.stdin.take().unwrap().write_all((lines.join("\n") + "\n").as_bytes()).await.unwrap();
        let o = c.wait_with_output().await.unwrap();
        Ok((o.status.code().map(|c| c as u32), String::from_utf8_lossy(&[o.stdout, o.stderr].concat()).into_owned()))
    };
    let names = |d: &Path| {
        let mut v: Vec<_> = std::fs::read_dir(d).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        v.sort();
        v
    };
    let all = ["-rf", "@list", "$HOME;ls", "sub dir"];
    compress_with(&s, &at, &all, "all: 1.tar.gz".replace(':', "").as_str(), run).await.unwrap();
    assert_eq!(names(&w), ["$HOME;ls", "-rf", "@list", "all 1.tar.gz", "sub dir"]);

    // everything is there already: it goes into a folder of its own
    let (path, clashes) = extract_with(&s, &format!("{at}/all 1.tar.gz"), true, run).await.unwrap();
    assert_eq!((path, clashes), (format!("{at}/all 1"), 4));
    let out = w.join("all 1");
    assert_eq!(names(&out), ["$HOME;ls", "-rf", "@list", "sub dir"]);
    assert_eq!(std::fs::read(out.join("-rf")).unwrap(), b"dash");
    assert_eq!(std::fs::read(out.join("sub dir/deep/größe.txt")).unwrap(), b"deep");

    // a single compressed file
    let gz = tokio::process::Command::new(&sh).args(["-c", "gzip -c ./-rf > log.1.gz"]).current_dir(&w).status().await.unwrap();
    assert!(gz.success());
    assert_eq!(extract_with(&s, &format!("{at}/log.1.gz"), true, run).await.unwrap(), (format!("{at}/log.1"), 0));
    assert_eq!(std::fs::read(w.join("log.1")).unwrap(), b"dash");

    // a zip (one stored file `in.txt` holding "hi"), and a damaged one
    let name = b"in.txt";
    let (crc, n) = (0xd8932aacu32.to_le_bytes(), name.len() as u16);
    let meta = [&[0u8; 8][..], &crc, &2u32.to_le_bytes(), &2u32.to_le_bytes(), &n.to_le_bytes(), &[0, 0]].concat();
    let local = [&b"PK\x03\x04\x0a\0"[..], &meta, name, b"hi"].concat();
    let central = [&b"PK\x01\x02\x0a\0\x0a\0"[..], &meta, &[0; 14], name].concat();
    let end = [&b"PK\x05\x06\0\0\0\0\x01\0\x01\0"[..], &(central.len() as u32).to_le_bytes(), &(local.len() as u32).to_le_bytes(), &[0, 0]].concat();
    let zip = [local, central, end].concat();
    std::fs::write(w.join("site.zip"), &zip).unwrap();
    std::fs::write(w.join("bad.zip"), &zip[..40]).unwrap();
    std::fs::write(w.join("bad.tgz"), b"not an archive").unwrap();
    assert_eq!(extract_with(&s, &format!("{at}/site.zip"), false, run).await.unwrap(), (format!("{at}/site"), 0));
    assert_eq!(std::fs::read(w.join("site/in.txt")).unwrap(), b"hi");
    let before = names(&w);
    for bad in ["bad.zip", "bad.tgz"] {
        let e = extract_with(&s, &format!("{at}/{bad}"), true, run).await.unwrap_err();
        println!("{bad}: {e}");
    }
    assert!(!w.join("x.zip").exists());
    if let Err(e) = compress_with(&s, &at, &all, "x.zip", run).await {
        println!("zip: {e}"); // Git for Windows has none
        assert!(e.contains("Choose .tar.gz"), "{e}");
        assert_eq!(names(&w), before, "something was left behind");
    }
    drop(s);
    let _ = server.kill().await;
    std::fs::remove_dir_all(&dir).unwrap();
}
