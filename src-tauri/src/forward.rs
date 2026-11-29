//! Port forwarding: local (-L), remote (-R), dynamic SOCKS5/SOCKS4(a) (-D).
//! Contract: ../../src/api.ts.

use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{AbortHandle, JoinSet};

use crate::state::{AppState, Conn, RemoteRoutes};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ForwardKind { Local, Remote, Dynamic }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ForwardSpec {
    pub id: String,
    pub kind: ForwardKind,
    pub bind_host: String,
    pub bind_port: u16,
    #[serde(default)]
    pub dest_host: Option<String>,
    #[serde(default)]
    pub dest_port: Option<u16>,
    #[serde(default)]
    pub auto_start: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActiveForward {
    pub forward_id: String,
    pub conn_id: String,
    pub spec: ForwardSpec,
    pub bound_port: u16,
}

/// How to stop a running forward.
enum Stopper {
    /// Listener task (local / dynamic). Aborting it drops its JoinSet, which aborts every
    /// live tunnelled connection of the forward.
    Task(AbortHandle),
    /// Server-side listener (remote).
    Remote { conn: Weak<Conn>, routes: RemoteRoutes, host: String, port: u32 },
}

struct Entry {
    info: ActiveForward,
    stop: Stopper,
}

type Registry = Arc<Mutex<HashMap<String, Entry>>>;

#[derive(Default)]
pub struct ForwardState {
    inner: Registry,
}

/// Timeout for a SOCKS client to complete its handshake.
const SOCKS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

fn same_spec(a: &ForwardSpec, b: &ForwardSpec) -> bool {
    a.id == b.id
        && a.kind == b.kind
        && a.bind_host == b.bind_host
        && a.bind_port == b.bind_port
        && a.dest_host == b.dest_host
        && a.dest_port == b.dest_port
}

/// Normalize a local bind host: empty -> loopback, "*" -> all interfaces.
fn local_bind_host(h: &str) -> String {
    match h.trim() {
        "" | "localhost" => "127.0.0.1".into(),
        "*" => "0.0.0.0".into(),
        other => other.trim_start_matches('[').trim_end_matches(']').to_string(),
    }
}

/// Normalize a remote bind host as sent in the tcpip-forward request (OpenSSH semantics:
/// "localhost" = loopback only, "" = all interfaces). Empty input means loopback, "*" means all.
fn remote_bind_host(h: &str) -> String {
    match h.trim() {
        "" => "localhost".into(),
        "*" => "".into(),
        other => other.to_string(),
    }
}

fn bind_error(host: &str, port: u16, e: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        AddrInUse => format!("Port {port} on {host} is already in use"),
        AddrNotAvailable => format!("Address {host} is not available on this machine"),
        PermissionDenied => format!("Permission denied binding {host}:{port} (port reserved or privileged)"),
        _ => format!("Cannot listen on {host}:{port}: {e}"),
    }
}

async fn bind(host: &str, port: u16) -> Result<TcpListener, String> {
    TcpListener::bind((host, port)).await.map_err(|e| bind_error(host, port, &e))
}

/// Called by ssh.rs right after a connection is established, for each autoStart forward,
/// and by forward_start. Must not block: spawn listener tasks and return.
pub async fn start_forward(app: &AppState, fw: &ForwardState, conn_id: &str, spec: ForwardSpec) -> Result<ActiveForward, String> {
    let conn = app.conn(conn_id)?;

    // Idempotent: starting an identical spec twice on one connection returns the running one.
    if let Some(existing) = fw
        .inner
        .lock()
        .unwrap()
        .values()
        .find(|e| e.info.conn_id == conn_id && same_spec(&e.info.spec, &spec))
        .map(|e| e.info.clone())
    {
        return Ok(existing);
    }

    let forward_id = uuid::Uuid::new_v4().to_string();
    let (bound_port, stop) = match spec.kind {
        ForwardKind::Local => {
            let dest_host = spec
                .dest_host
                .clone()
                .filter(|h| !h.trim().is_empty())
                .ok_or("Local forward needs a destination host")?;
            let dest_port = spec.dest_port.filter(|p| *p != 0).ok_or("Local forward needs a destination port")?;
            let host = local_bind_host(&spec.bind_host);
            let listener = bind(&host, spec.bind_port).await?;
            let port = listener.local_addr().map(|a| a.port()).unwrap_or(spec.bind_port);
            let task = tokio::spawn(run_listener(
                listener,
                Arc::downgrade(&conn),
                fw.inner.clone(),
                forward_id.clone(),
                Mode::Local { host: dest_host, port: dest_port },
            ));
            (port, Stopper::Task(task.abort_handle()))
        }
        ForwardKind::Dynamic => {
            let host = local_bind_host(&spec.bind_host);
            let listener = bind(&host, spec.bind_port).await?;
            let port = listener.local_addr().map(|a| a.port()).unwrap_or(spec.bind_port);
            let task = tokio::spawn(run_listener(
                listener,
                Arc::downgrade(&conn),
                fw.inner.clone(),
                forward_id.clone(),
                Mode::Socks,
            ));
            (port, Stopper::Task(task.abort_handle()))
        }
        ForwardKind::Remote => {
            let dest_port = spec.dest_port.filter(|p| *p != 0).ok_or("Remote forward needs a destination port")?;
            let dest_host = spec
                .dest_host
                .clone()
                .filter(|h| !h.trim().is_empty())
                .unwrap_or_else(|| "127.0.0.1".into());
            let host = remote_bind_host(&spec.bind_host);
            let shown = if host.is_empty() { "*" } else { host.as_str() };
            let got = conn.handle.tcpip_forward(host.clone(), spec.bind_port as u32).await.map_err(|e| match e {
                russh::Error::RequestDenied => format!(
                    "Server refused remote forward on {shown}:{} (port in use, or forwarding disabled by the server)",
                    spec.bind_port
                ),
                e => format!("Remote forward on {shown}:{} failed: {e}", spec.bind_port),
            })?;
            // The reply carries a port only when port 0 (server-chosen) was requested.
            let port = if got == 0 { spec.bind_port as u32 } else { got };
            conn.remote_routes.lock().unwrap().insert((host.clone(), port), (dest_host, dest_port));
            (
                u16::try_from(port).unwrap_or(spec.bind_port),
                Stopper::Remote { conn: Arc::downgrade(&conn), routes: conn.remote_routes.clone(), host, port },
            )
        }
    };

    let info = ActiveForward { forward_id: forward_id.clone(), conn_id: conn_id.to_string(), spec, bound_port };
    fw.inner.lock().unwrap().insert(forward_id, Entry { info: info.clone(), stop });
    Ok(info)
}

/// Stop a forward that has already been removed from the registry. Returns a future for the
/// async part (remote cancel), which callers may await or spawn.
fn stop_entry(e: Entry) -> Option<impl std::future::Future<Output = ()> + Send + 'static> {
    match e.stop {
        Stopper::Task(h) => {
            h.abort();
            None
        }
        Stopper::Remote { conn, routes, host, port } => {
            routes.lock().unwrap().remove(&(host.clone(), port));
            let conn = conn.upgrade()?;
            Some(async move {
                let cancel = conn.handle.cancel_tcpip_forward(host, port);
                let _ = tokio::time::timeout(Duration::from_secs(10), cancel).await;
            })
        }
    }
}

/// Called by ssh.rs when a connection is closed: stop every forward of that connection.
pub fn stop_all_for_conn(fw: &ForwardState, conn_id: &str) {
    let removed: Vec<Entry> = {
        let mut map = fw.inner.lock().unwrap();
        let ids: Vec<String> = map.iter().filter(|(_, e)| e.info.conn_id == conn_id).map(|(k, _)| k.clone()).collect();
        ids.iter().filter_map(|id| map.remove(id)).collect()
    };
    for e in removed {
        if let Some(fut) = stop_entry(e) {
            tauri::async_runtime::spawn(fut);
        }
    }
}

#[tauri::command]
pub async fn forward_start(app: State<'_, AppState>, fw: State<'_, ForwardState>, conn_id: String, spec: ForwardSpec) -> Result<ActiveForward, String> {
    start_forward(&app, &fw, &conn_id, spec).await
}

#[tauri::command]
pub async fn forward_stop(fw: State<'_, ForwardState>, forward_id: String) -> Result<(), String> {
    let e = fw.inner.lock().unwrap().remove(&forward_id);
    if let Some(fut) = e.and_then(stop_entry) {
        fut.await;
    }
    Ok(())
}

#[tauri::command]
pub async fn forward_list(fw: State<'_, ForwardState>, conn_id: Option<String>) -> Result<Vec<ActiveForward>, String> {
    let mut v: Vec<ActiveForward> = fw
        .inner
        .lock()
        .unwrap()
        .values()
        .filter(|e| conn_id.as_deref().is_none_or(|c| e.info.conn_id == c))
        .map(|e| e.info.clone())
        .collect();
    v.sort_by(|a, b| (&a.conn_id, a.bound_port).cmp(&(&b.conn_id, b.bound_port)));
    Ok(v)
}

// ───────────────────────── listener / tunnels ─────────────────────────

#[derive(Clone)]
enum Mode {
    Local { host: String, port: u16 },
    Socks,
}

async fn run_listener(listener: TcpListener, conn: Weak<Conn>, registry: Registry, forward_id: String, mode: Mode) {
    // Every tunnelled connection lives in this set: when this task is aborted (forward stopped)
    // the set is dropped and all of them are aborted too.
    let mut conns: JoinSet<()> = JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (sock, peer) = match accepted {
                    Ok(x) => x,
                    // transient errors (e.g. too many open files, connection reset before accept)
                    Err(_) => { tokio::time::sleep(Duration::from_millis(50)).await; continue; }
                };
                let Some(conn) = conn.upgrade() else { break };
                let mode = mode.clone();
                conns.spawn(async move {
                    let _ = sock.set_nodelay(true);
                    let _ = match mode {
                        Mode::Local { host, port } => tunnel(&conn, sock, peer, &host, port).await,
                        Mode::Socks => socks_session(&conn, sock, peer).await,
                    };
                });
            }
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
        }
    }
    // connection went away: deregister ourselves
    registry.lock().unwrap().remove(&forward_id);
}

async fn open_direct(conn: &Conn, host: &str, port: u16, peer: SocketAddr) -> Result<russh::Channel<russh::client::Msg>, russh::Error> {
    conn.handle
        .channel_open_direct_tcpip(host.to_string(), port as u32, peer.ip().to_string(), peer.port() as u32)
        .await
}

async fn tunnel(conn: &Conn, mut sock: TcpStream, peer: SocketAddr, host: &str, port: u16) -> Result<(), String> {
    let ch = open_direct(conn, host, port, peer).await.map_err(|e| e.to_string())?;
    let mut stream = ch.into_stream();
    let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
    Ok(())
}

async fn socks_session(conn: &Conn, mut sock: TcpStream, peer: SocketAddr) -> Result<(), String> {
    let req = tokio::time::timeout(SOCKS_HANDSHAKE_TIMEOUT, socks_handshake(&mut sock))
        .await
        .map_err(|_| "SOCKS handshake timeout".to_string())??;
    match open_direct(conn, &req.host, req.port, peer).await {
        Ok(ch) => {
            sock.write_all(&req.version.reply(SocksReply::Succeeded)).await.map_err(|e| e.to_string())?;
            let mut stream = ch.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
            Ok(())
        }
        Err(e) => {
            let code = match &e {
                russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::ConnectFailed) => SocksReply::ConnectionRefused,
                russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::AdministrativelyProhibited) => SocksReply::NotAllowed,
                _ => SocksReply::GeneralFailure,
            };
            let _ = sock.write_all(&req.version.reply(code)).await;
            Err(e.to_string())
        }
    }
}

// ───────────────────────── SOCKS protocol ─────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SocksVersion { V4, V5 }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SocksReply {
    Succeeded,
    GeneralFailure,
    NotAllowed,
    ConnectionRefused,
    CommandNotSupported,
    AddressTypeNotSupported,
}

impl SocksVersion {
    fn reply(self, r: SocksReply) -> Vec<u8> {
        match self {
            SocksVersion::V5 => {
                let code = match r {
                    SocksReply::Succeeded => 0x00,
                    SocksReply::GeneralFailure => 0x01,
                    SocksReply::NotAllowed => 0x02,
                    SocksReply::ConnectionRefused => 0x05,
                    SocksReply::CommandNotSupported => 0x07,
                    SocksReply::AddressTypeNotSupported => 0x08,
                };
                // BND.ADDR / BND.PORT: 0.0.0.0:0 (we don't know the server-side socket)
                vec![0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]
            }
            SocksVersion::V4 => {
                let code = if r == SocksReply::Succeeded { 0x5A } else { 0x5B };
                vec![0x00, code, 0, 0, 0, 0, 0, 0]
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct SocksRequest {
    version: SocksVersion,
    host: String,
    port: u16,
}

/// Read a NUL-terminated string (SOCKS4 user id / 4a host name).
async fn read_cstr<S: AsyncRead + Unpin>(s: &mut S, max: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let b = s.read_u8().await.map_err(|e| e.to_string())?;
        if b == 0 {
            return Ok(out);
        }
        if out.len() >= max {
            return Err("SOCKS4 field too long".into());
        }
        out.push(b);
    }
}

/// Perform the server side of a SOCKS5 (no-auth, CONNECT) or SOCKS4/4a (CONNECT) handshake,
/// up to but not including the final reply. Error replies are written here.
async fn socks_handshake<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S) -> Result<SocksRequest, String> {
    let io = |e: std::io::Error| e.to_string();
    let ver = s.read_u8().await.map_err(io)?;
    match ver {
        0x05 => {
            let n = s.read_u8().await.map_err(io)? as usize;
            let mut methods = vec![0u8; n];
            s.read_exact(&mut methods).await.map_err(io)?;
            if !methods.contains(&0x00) {
                let _ = s.write_all(&[0x05, 0xFF]).await;
                return Err("SOCKS5 client offers no supported auth method".into());
            }
            s.write_all(&[0x05, 0x00]).await.map_err(io)?;

            let mut hdr = [0u8; 4];
            s.read_exact(&mut hdr).await.map_err(io)?;
            let [v, cmd, _rsv, atyp] = hdr;
            if v != 0x05 {
                return Err("bad SOCKS5 request version".into());
            }
            let host = match atyp {
                0x01 => {
                    let mut a = [0u8; 4];
                    s.read_exact(&mut a).await.map_err(io)?;
                    Ipv4Addr::from(a).to_string()
                }
                0x03 => {
                    let len = s.read_u8().await.map_err(io)? as usize;
                    let mut d = vec![0u8; len];
                    s.read_exact(&mut d).await.map_err(io)?;
                    String::from_utf8(d).map_err(|_| "SOCKS5 domain is not UTF-8".to_string())?
                }
                0x04 => {
                    let mut a = [0u8; 16];
                    s.read_exact(&mut a).await.map_err(io)?;
                    Ipv6Addr::from(a).to_string()
                }
                _ => {
                    let _ = s.write_all(&SocksVersion::V5.reply(SocksReply::AddressTypeNotSupported)).await;
                    return Err("SOCKS5 address type not supported".into());
                }
            };
            let port = s.read_u16().await.map_err(io)?;
            if cmd != 0x01 {
                let _ = s.write_all(&SocksVersion::V5.reply(SocksReply::CommandNotSupported)).await;
                return Err("only SOCKS CONNECT is supported".into());
            }
            Ok(SocksRequest { version: SocksVersion::V5, host, port })
        }
        0x04 => {
            let cmd = s.read_u8().await.map_err(io)?;
            let port = s.read_u16().await.map_err(io)?;
            let mut ip = [0u8; 4];
            s.read_exact(&mut ip).await.map_err(io)?;
            let _user = read_cstr(s, 255).await?;
            // SOCKS4a: 0.0.0.x (x != 0) means "host name follows"
            let host = if ip[0] == 0 && ip[1] == 0 && ip[2] == 0 && ip[3] != 0 {
                let d = read_cstr(s, 255).await?;
                String::from_utf8(d).map_err(|_| "SOCKS4a host is not UTF-8".to_string())?
            } else {
                Ipv4Addr::from(ip).to_string()
            };
            if cmd != 0x01 {
                let _ = s.write_all(&SocksVersion::V4.reply(SocksReply::CommandNotSupported)).await;
                return Err("only SOCKS CONNECT is supported".into());
            }
            Ok(SocksRequest { version: SocksVersion::V4, host, port })
        }
        v => Err(format!("unsupported SOCKS version {v}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run(input: &[u8]) -> (Result<SocksRequest, String>, Vec<u8>) {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(input).await.unwrap();
        let res = socks_handshake(&mut server).await;
        drop(server);
        let mut out = Vec::new();
        client.read_to_end(&mut out).await.unwrap();
        (res, out)
    }

    #[tokio::test]
    async fn socks5_ipv4() {
        let (r, out) = run(&[5, 1, 0, 5, 1, 0, 1, 10, 0, 0, 1, 0x1F, 0x90]).await;
        assert_eq!(r.unwrap(), SocksRequest { version: SocksVersion::V5, host: "10.0.0.1".into(), port: 8080 });
        assert_eq!(out, [5, 0]);
    }

    #[tokio::test]
    async fn socks5_domain() {
        let mut req = vec![5, 2, 2, 0, 5, 1, 0, 3, 11];
        req.extend_from_slice(b"example.com");
        req.extend_from_slice(&443u16.to_be_bytes());
        let (r, _) = run(&req).await;
        assert_eq!(r.unwrap(), SocksRequest { version: SocksVersion::V5, host: "example.com".into(), port: 443 });
    }

    #[tokio::test]
    async fn socks5_ipv6() {
        let mut req = vec![5, 1, 0, 5, 1, 0, 4];
        req.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        req.extend_from_slice(&22u16.to_be_bytes());
        let (r, _) = run(&req).await;
        assert_eq!(r.unwrap().host, "::1");
    }

    #[tokio::test]
    async fn socks5_no_acceptable_auth() {
        let (r, out) = run(&[5, 1, 2]).await;
        assert!(r.is_err());
        assert_eq!(out, [5, 0xFF]);
    }

    #[tokio::test]
    async fn socks5_bind_rejected() {
        let (r, out) = run(&[5, 1, 0, 5, 2, 0, 1, 1, 2, 3, 4, 0, 80]).await;
        assert!(r.is_err());
        assert_eq!(out, [5, 0, 5, 7, 0, 1, 0, 0, 0, 0, 0, 0]);
    }

    #[tokio::test]
    async fn socks5_bad_atyp() {
        let (r, out) = run(&[5, 1, 0, 5, 1, 0, 9]).await;
        assert!(r.is_err());
        assert_eq!(&out[2..4], &[5, 8]);
    }

    #[tokio::test]
    async fn socks4_and_4a() {
        let (r, out) = run(&[4, 1, 0, 80, 192, 168, 1, 2, b'u', 0]).await;
        assert_eq!(r.unwrap(), SocksRequest { version: SocksVersion::V4, host: "192.168.1.2".into(), port: 80 });
        assert!(out.is_empty());
        let mut req = vec![4, 1, 0, 80, 0, 0, 0, 1, 0];
        req.extend_from_slice(b"host.lan\0");
        let (r, _) = run(&req).await;
        assert_eq!(r.unwrap().host, "host.lan");
    }

    #[tokio::test]
    async fn bad_version() {
        let (r, _) = run(&[3]).await;
        assert!(r.is_err());
    }

    #[test]
    fn replies() {
        assert_eq!(SocksVersion::V5.reply(SocksReply::Succeeded), [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
        assert_eq!(SocksVersion::V5.reply(SocksReply::ConnectionRefused)[1], 5);
        assert_eq!(SocksVersion::V4.reply(SocksReply::Succeeded), [0, 0x5A, 0, 0, 0, 0, 0, 0]);
        assert_eq!(SocksVersion::V4.reply(SocksReply::GeneralFailure)[1], 0x5B);
    }

    #[test]
    fn bind_hosts() {
        assert_eq!(local_bind_host(""), "127.0.0.1");
        assert_eq!(local_bind_host("*"), "0.0.0.0");
        assert_eq!(local_bind_host("[::1]"), "::1");
        assert_eq!(local_bind_host("0.0.0.0"), "0.0.0.0");
        assert_eq!(remote_bind_host(""), "localhost");
        assert_eq!(remote_bind_host("*"), "");
        assert_eq!(remote_bind_host("0.0.0.0"), "0.0.0.0");
    }

    #[tokio::test]
    async fn bind_in_use_is_clear() {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        let err = bind("127.0.0.1", port).await.unwrap_err();
        assert!(err.contains("already in use") || err.contains("Permission denied"), "{err}");
    }
}
