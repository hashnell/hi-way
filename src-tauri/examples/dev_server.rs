//! Hi-Way development SSH server — for testing the client without a real host. NOT for production.
//!
//!   cargo run --example dev_server -- [port] [sftp-root]
//!
//! * listens on 127.0.0.1:<port> (default 2222)
//! * Ed25519 host key persisted in target/dev_server_host_ed25519 (so known_hosts remembering can be tested)
//! * auth: password "hiway" for any user, or any public key listed in target/dev_server_authorized_keys
//!   (if that file doesn't exist, every public key is accepted). User "kbd" forces keyboard-interactive.
//! * shell: a tiny line-editing fake shell (echo, `help`, `exit`, `seq N`, `size`, `color`)
//! * exec: `echo ...`, plus the authorized_keys installer command Hi-Way sends (appends to the file above)
//! * direct-tcpip (local/dynamic forwards, jump host) and tcpip-forward (remote forwards)
//! * sftp subsystem over a sandbox directory (default target/dev_server_sftp)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use russh::keys::ssh_key::{LineEnding, PrivateKey, PublicKey};
use russh::server::{Auth, Msg, Server as _, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId, MethodKind, MethodSet};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle as HandleReply, SftpHandle, Name, OpenFlags, Status, StatusCode, Version,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Mutex;

const PASSWORD: &str = "hiway";

fn target_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target")
}

#[derive(Clone)]
struct Server {
    sftp_root: Arc<PathBuf>,
}

impl russh::server::Server for Server {
    type Handler = Conn;
    fn new_client(&mut self, peer: Option<std::net::SocketAddr>) -> Conn {
        println!("[dev_server] client connected: {peer:?}");
        Conn { sftp_root: self.sftp_root.clone(), channels: Default::default(), lines: Default::default(), size: (80, 24) }
    }
}

struct Conn {
    sftp_root: Arc<PathBuf>,
    channels: Arc<Mutex<HashMap<ChannelId, Channel<Msg>>>>,
    lines: HashMap<ChannelId, String>,
    size: (u32, u32),
}

fn authorized_keys() -> Option<Vec<PublicKey>> {
    let text = std::fs::read_to_string(target_dir().join("dev_server_authorized_keys")).ok()?;
    Some(text.lines().filter_map(|l| PublicKey::from_openssh(l.trim()).ok()).collect())
}

const PROMPT: &str = "\x1b[1;32mdev@hi-way\x1b[0m:\x1b[1;34m~\x1b[0m$ ";

impl russh::server::Handler for Conn {
    type Error = anyhow::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user != "kbd" && password == PASSWORD {
            println!("[dev_server] password auth ok for {user}");
            return Ok(Auth::Accept);
        }
        let mut methods = MethodSet::empty();
        methods.push(MethodKind::Password);
        methods.push(MethodKind::PublicKey);
        methods.push(MethodKind::KeyboardInteractive);
        Ok(Auth::Reject { proceed_with_methods: Some(methods), partial_success: false })
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        _user: &str,
        _submethods: &str,
        response: Option<russh::server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        match response {
            None => Ok(Auth::Partial {
                name: "dev".into(),
                instructions: "".into(),
                prompts: vec![("Password: ".into(), false)].into(),
            }),
            Some(mut r) => {
                let ok = r.next().map(|a| a.as_ref() == PASSWORD.as_bytes()).unwrap_or(false);
                println!("[dev_server] keyboard-interactive auth ok={ok}");
                Ok(if ok { Auth::Accept } else { Auth::reject() })
            }
        }
    }

    async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
        let ok = match authorized_keys() {
            Some(list) => list.iter().any(|k| k.key_data() == key.public_key.key_data()),
            None => true,
        };
        println!("[dev_server] publickey auth {} for {user}: ok={ok}", key.algorithm.as_str());
        Ok(if ok { Auth::Accept } else { Auth::reject() })
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.lock().await.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        println!("[dev_server] pty {term} {cols}x{rows}");
        self.size = (cols, rows);
        session.channel_success(channel)?;
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        _channel: ChannelId,
        cols: u32,
        rows: u32,
        _pw: u32,
        _ph: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        println!("[dev_server] resize {cols}x{rows}");
        self.size = (cols, rows);
        Ok(())
    }

    async fn shell_request(&mut self, channel: ChannelId, session: &mut Session) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        self.lines.insert(channel, String::new());
        session.data(channel, format!("Welcome to the Hi-Way dev server. Type `help`.\r\n{PROMPT}"))?;
        Ok(())
    }

    async fn exec_request(&mut self, channel: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        let cmd = String::from_utf8_lossy(data).to_string();
        println!("[dev_server] exec: {cmd}");
        session.channel_success(channel)?;
        let mut code = 0;
        if cmd.contains("authorized_keys") {
            // Hi-Way key installer: extract the quoted key and append it
            if let Some(key) = cmd.split('\'').nth(1) {
                let path = target_dir().join("dev_server_authorized_keys");
                let existing = std::fs::read_to_string(&path).unwrap_or_default();
                if !existing.lines().any(|l| l.trim() == key) {
                    std::fs::write(&path, format!("{existing}{key}\n"))?;
                }
            } else {
                code = 1;
            }
        } else if let Some(rest) = cmd.strip_prefix("echo ") {
            session.data(channel, format!("{rest}\n"))?;
        } else {
            session.extended_data(channel, 1, format!("dev_server: unknown command: {cmd}\n"))?;
            code = 127;
        }
        session.exit_status_request(channel, code)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }

    async fn data(&mut self, channel: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
        let Some(line) = self.lines.get_mut(&channel) else { return Ok(()) };
        let mut out = String::new();
        let mut finished: Option<String> = None;
        for ch in String::from_utf8_lossy(data).chars() {
            match ch {
                '\r' | '\n' => {
                    out.push_str("\r\n");
                    finished = Some(std::mem::take(line));
                    break;
                }
                '\u{7f}' | '\u{8}' => {
                    if line.pop().is_some() {
                        out.push_str("\x08 \x08");
                    }
                }
                '\u{3}' => {
                    line.clear();
                    out.push_str(&format!("^C\r\n{PROMPT}"));
                }
                c if !c.is_control() => {
                    line.push(c);
                    out.push(c);
                }
                _ => {}
            }
        }
        if let Some(cmd) = finished {
            let cmd = cmd.trim().to_string();
            match cmd.split_whitespace().next().unwrap_or("") {
                "" => {}
                "help" => out.push_str("commands: help, echo <text>, seq <n>, size, color, exit\r\n"),
                "echo" => out.push_str(&format!("{}\r\n", cmd[4..].trim())),
                "size" => out.push_str(&format!("{}x{}\r\n", self.size.0, self.size.1)),
                "color" => {
                    for i in 0..8 {
                        out.push_str(&format!("\x1b[3{i}m color {i} \x1b[0m"));
                    }
                    out.push_str("\r\n");
                }
                "seq" => {
                    let n: u32 = cmd.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(10);
                    for i in 1..=n.min(100_000) {
                        out.push_str(&format!("{i}\r\n"));
                    }
                }
                "exit" => {
                    session.data(channel, "logout\r\n".to_string())?;
                    session.exit_status_request(channel, 0)?;
                    session.eof(channel)?;
                    session.close(channel)?;
                    self.lines.remove(&channel);
                    return Ok(());
                }
                other => out.push_str(&format!("{other}: command not found\r\n")),
            }
            out.push_str(PROMPT);
        }
        if !out.is_empty() {
            session.data(channel, out)?;
        }
        Ok(())
    }

    async fn subsystem_request(&mut self, channel_id: ChannelId, name: &str, session: &mut Session) -> Result<(), Self::Error> {
        if name == "sftp" {
            let channel = self.channels.lock().await.remove(&channel_id);
            if let Some(channel) = channel {
                session.channel_success(channel_id)?;
                let fs = Sftp { root: self.sftp_root.clone(), handles: HashMap::new(), next: 0 };
                russh_sftp::server::run(channel.into_stream(), fs).await;
                return Ok(());
            }
        }
        session.channel_failure(channel_id)?;
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _oa: &str,
        _op: u32,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        println!("[dev_server] direct-tcpip -> {host}:{port}");
        match tokio::net::TcpStream::connect((host, port as u16)).await {
            Ok(mut tcp) => {
                reply.accept().await;
                tokio::spawn(async move {
                    let mut s = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut s).await;
                });
            }
            Err(_) => reply.reject(russh::ChannelOpenFailure::ConnectFailed).await,
        }
        Ok(())
    }

    async fn tcpip_forward(&mut self, address: &str, port: &mut u32, session: &mut Session) -> Result<bool, Self::Error> {
        let bind = if address.is_empty() || address == "localhost" { "127.0.0.1" } else { address };
        let listener = match tokio::net::TcpListener::bind((bind, *port as u16)).await {
            Ok(l) => l,
            Err(_) => return Ok(false),
        };
        let bound = listener.local_addr()?.port() as u32;
        println!("[dev_server] tcpip-forward {address}:{bound}");
        if *port == 0 {
            *port = bound;
        }
        let handle = session.handle();
        let address = address.to_string();
        tokio::spawn(async move {
            while let Ok((mut sock, peer)) = listener.accept().await {
                let handle = handle.clone();
                let address = address.clone();
                tokio::spawn(async move {
                    if let Ok(ch) = handle
                        .channel_open_forwarded_tcpip(address, bound, peer.ip().to_string(), peer.port() as u32)
                        .await
                    {
                        let mut s = ch.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut sock, &mut s).await;
                    }
                });
            }
        });
        Ok(true)
    }
}

// ───────────────────────── SFTP over a sandbox directory ─────────────────────────

enum H {
    File(tokio::fs::File),
    Dir(Option<Vec<File>>),
}

struct Sftp {
    root: Arc<PathBuf>,
    handles: HashMap<String, H>,
    next: u64,
}

fn status(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: "Ok".into(), language_tag: "en-US".into() }
}

fn hk(h: &SftpHandle) -> String {
    String::from_utf8_lossy(h.as_bytes()).to_string()
}

fn io_code(e: std::io::Error) -> StatusCode {
    match e.kind() {
        std::io::ErrorKind::NotFound => StatusCode::NoSuchFile,
        std::io::ErrorKind::PermissionDenied => StatusCode::PermissionDenied,
        _ => StatusCode::Failure,
    }
}

fn attrs_of(md: &std::fs::Metadata) -> FileAttributes {
    let mut a = FileAttributes::default();
    a.size = Some(md.len());
    let mode = if md.is_dir() { 0o040755 } else if md.file_type().is_symlink() { 0o120777 } else { 0o100644 };
    a.permissions = Some(mode);
    a.mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as u32);
    a.atime = a.mtime;
    a.uid = Some(1000);
    a.gid = Some(1000);
    a.user = Some("dev".into());
    a.group = Some("dev".into());
    a
}

impl Sftp {
    /// Map a POSIX path from the client into the sandbox, refusing escapes.
    fn local(&self, p: &str) -> Result<PathBuf, StatusCode> {
        let mut out = self.root.as_ref().clone();
        let mut parts: Vec<&str> = Vec::new();
        for seg in p.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                s if s.contains('\\') || s.contains(':') => return Err(StatusCode::PermissionDenied),
                s => parts.push(s),
            }
        }
        for s in parts {
            out.push(s);
        }
        Ok(out)
    }

    fn virt(&self, local: &Path) -> String {
        let rel = local.strip_prefix(self.root.as_ref()).unwrap_or(Path::new(""));
        let s: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect();
        format!("/{}", s.join("/"))
    }

    fn new_handle(&mut self, h: H) -> String {
        self.next += 1;
        let id = format!("h{}", self.next);
        self.handles.insert(id.clone(), h);
        id
    }
}

impl russh_sftp::server::Handler for Sftp {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(&mut self, _version: u32, _ext: HashMap<String, String>) -> Result<Version, Self::Error> {
        Ok(Version::new())
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        let local = self.local(&path)?;
        Ok(Name { id, files: vec![File::dummy(self.virt(&local))] })
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<HandleReply, Self::Error> {
        let dir = self.local(&path)?;
        let mut files = Vec::new();
        let mut rd = tokio::fs::read_dir(&dir).await.map_err(io_code)?;
        while let Ok(Some(e)) = rd.next_entry().await {
            if let Ok(md) = e.metadata().await {
                files.push(File::new(e.file_name().to_string_lossy().to_string(), attrs_of(&md)));
            }
        }
        let handle = self.new_handle(H::Dir(Some(files)));
        Ok(HandleReply { id, handle: handle.into() })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        match self.handles.get_mut(&hk(&handle)) {
            Some(H::Dir(files)) => match files.take() {
                Some(f) if !f.is_empty() => Ok(Name { id, files: f }),
                _ => Err(StatusCode::Eof),
            },
            _ => Err(StatusCode::Failure),
        }
    }

    async fn open(&mut self, id: u32, filename: String, pflags: OpenFlags, _attrs: FileAttributes) -> Result<HandleReply, Self::Error> {
        let path = self.local(&filename)?;
        let f = tokio::fs::OpenOptions::new()
            .read(pflags.contains(OpenFlags::READ))
            .write(pflags.contains(OpenFlags::WRITE) || pflags.contains(OpenFlags::APPEND))
            .append(pflags.contains(OpenFlags::APPEND))
            .create(pflags.contains(OpenFlags::CREATE))
            .create_new(pflags.contains(OpenFlags::CREATE | OpenFlags::EXCLUDE))
            .truncate(pflags.contains(OpenFlags::TRUNCATE))
            .open(&path)
            .await
            .map_err(io_code)?;
        let handle = self.new_handle(H::File(f));
        Ok(HandleReply { id, handle: handle.into() })
    }

    async fn read(&mut self, id: u32, handle: SftpHandle, offset: u64, len: u32) -> Result<Data, Self::Error> {
        let Some(H::File(f)) = self.handles.get_mut(&hk(&handle)) else { return Err(StatusCode::Failure) };
        f.seek(std::io::SeekFrom::Start(offset)).await.map_err(io_code)?;
        let mut buf = vec![0u8; len.min(256 * 1024) as usize];
        let n = f.read(&mut buf).await.map_err(io_code)?;
        if n == 0 {
            return Err(StatusCode::Eof);
        }
        buf.truncate(n);
        Ok(Data { id, data: buf })
    }

    async fn write(&mut self, id: u32, handle: SftpHandle, offset: u64, data: Vec<u8>) -> Result<Status, Self::Error> {
        let Some(H::File(f)) = self.handles.get_mut(&hk(&handle)) else { return Err(StatusCode::Failure) };
        f.seek(std::io::SeekFrom::Start(offset)).await.map_err(io_code)?;
        f.write_all(&data).await.map_err(io_code)?;
        Ok(status(id))
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        if let Some(H::File(mut f)) = self.handles.remove(&hk(&handle)) {
            let _ = f.flush().await;
        }
        Ok(status(id))
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        let md = tokio::fs::metadata(self.local(&path)?).await.map_err(io_code)?;
        Ok(Attrs { id, attrs: attrs_of(&md) })
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        let md = tokio::fs::symlink_metadata(self.local(&path)?).await.map_err(io_code)?;
        Ok(Attrs { id, attrs: attrs_of(&md) })
    }

    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Result<Attrs, Self::Error> {
        let Some(H::File(f)) = self.handles.get(&hk(&handle)) else { return Err(StatusCode::Failure) };
        let md = f.metadata().await.map_err(io_code)?;
        Ok(Attrs { id, attrs: attrs_of(&md) })
    }

    async fn setstat(&mut self, id: u32, _path: String, _attrs: FileAttributes) -> Result<Status, Self::Error> {
        Ok(status(id)) // permissions are not meaningful on the Windows sandbox; accept silently
    }

    async fn fsetstat(&mut self, id: u32, _handle: SftpHandle, _attrs: FileAttributes) -> Result<Status, Self::Error> {
        Ok(status(id))
    }

    async fn remove(&mut self, id: u32, filename: String) -> Result<Status, Self::Error> {
        tokio::fs::remove_file(self.local(&filename)?).await.map_err(io_code)?;
        Ok(status(id))
    }

    async fn mkdir(&mut self, id: u32, path: String, _attrs: FileAttributes) -> Result<Status, Self::Error> {
        tokio::fs::create_dir(self.local(&path)?).await.map_err(io_code)?;
        Ok(status(id))
    }

    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
        tokio::fs::remove_dir(self.local(&path)?).await.map_err(io_code)?;
        Ok(status(id))
    }

    async fn rename(&mut self, id: u32, oldpath: String, newpath: String) -> Result<Status, Self::Error> {
        tokio::fs::rename(self.local(&oldpath)?, self.local(&newpath)?).await.map_err(io_code)?;
        Ok(status(id))
    }
}

// ───────────────────────── main ─────────────────────────

fn host_key() -> PrivateKey {
    let path = target_dir().join("dev_server_host_ed25519");
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(k) = PrivateKey::from_openssh(text) {
            return k;
        }
    }
    let k = PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let _ = std::fs::create_dir_all(target_dir());
    let _ = std::fs::write(&path, k.to_openssh(LineEnding::LF).unwrap().as_bytes());
    k
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let port: u16 = args.next().and_then(|p| p.parse().ok()).unwrap_or(2222);
    let root = args.next().map(PathBuf::from).unwrap_or_else(|| target_dir().join("dev_server_sftp"));
    std::fs::create_dir_all(&root)?;
    let root = root.canonicalize()?;
    if std::fs::read_dir(&root)?.next().is_none() {
        std::fs::write(root.join("readme.txt"), "Hello from the Hi-Way dev server sandbox.\n")?;
        std::fs::create_dir_all(root.join("projects/demo"))?;
        std::fs::write(root.join("projects/demo/data.bin"), vec![7u8; 3 * 1024 * 1024])?;
    }

    let key = host_key();
    println!(
        "[dev_server] listening on 127.0.0.1:{port}  host key {}  sftp root {}",
        key.public_key().fingerprint(russh::keys::HashAlg::Sha256),
        root.display()
    );
    let config = russh::server::Config {
        auth_rejection_time: std::time::Duration::from_millis(300),
        auth_rejection_time_initial: Some(std::time::Duration::from_secs(0)),
        keys: vec![key],
        ..Default::default()
    };
    let mut server = Server { sftp_root: Arc::new(root) };
    server.run_on_address(Arc::new(config), ("127.0.0.1", port)).await?;
    Ok(())
}
