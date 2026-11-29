//! SSH core: connections, authentication (password / keyboard-interactive / private key incl.
//! Ed25519, ECDSA, RSA, PuTTY .ppk / agent), host-key verification against ~/.ssh/known_hosts,
//! jump hosts (ProxyJump), and PTY shell channels.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use russh::client::{self, Handle, KeyboardInteractiveAuthResponse, Msg, Session};
use russh::keys::agent::client::AgentClient;
use russh::keys::agent::AgentIdentity;
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use russh::{Channel, ChannelMsg, ChannelOpenFailure, Disconnect};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::ipc::{Channel as IpcChannel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, oneshot};

use crate::forward::{self, ForwardState};
use crate::sftp::{self, SftpState};
use crate::state::{es, AppState, Conn, HostKeyDecision, RemoteRoutes, Term, TermCmd};
use crate::store::{self, SessionProfile};

/// Error prefix telling the UI to prompt for a secret and retry.
/// Full format: "AUTH_REQUIRED:password:<message>" or "AUTH_REQUIRED:passphrase:<message>".
pub const AUTH_REQUIRED: &str = "AUTH_REQUIRED:";

// ───────────────────────── russh handler ─────────────────────────

pub struct Client {
    pub app: AppHandle,
    pub conn_id: String,
    pub host: String,
    pub port: u16,
    pub remote_routes: RemoteRoutes,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct HostKeyPrompt {
    request_id: String,
    host: String,
    port: u16,
    key_type: String,
    fingerprint: String,
    status: &'static str,
}

impl client::Handler for Client {
    type Error = anyhow::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let pubkey: PublicKey = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => PublicKey::from(cert.public_key().clone()),
        };
        verify_host_key(&self.app, &self.host, self.port, &pubkey).await
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let dest = {
            let routes = self.remote_routes.lock().unwrap();
            routes
                .get(&(connected_address.to_string(), connected_port))
                .cloned()
                .or_else(|| routes.iter().find(|((_, p), _)| *p == connected_port).map(|(_, v)| v.clone()))
        };
        let Some((host, port)) = dest else {
            reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await;
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(async move {
            match tokio::net::TcpStream::connect((host.as_str(), port)).await {
                Ok(mut tcp) => {
                    let _ = tcp.set_nodelay(true);
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
                }
                Err(_) => {
                    let _ = channel.close().await;
                }
            }
        });
        Ok(())
    }

    async fn disconnected(&mut self, reason: client::DisconnectReason<Self::Error>) -> Result<(), Self::Error> {
        let text = match &reason {
            client::DisconnectReason::ReceivedDisconnect(info) => format!("server closed the connection ({info:?})"),
            client::DisconnectReason::Error(e) => format!("connection lost: {e}"),
        };
        cleanup_conn(&self.app, &self.conn_id, &text);
        match reason {
            client::DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            client::DisconnectReason::Error(e) => Err(e),
        }
    }
}

fn known_hosts_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".ssh").join("known_hosts"))
}

async fn verify_host_key(app: &AppHandle, host: &str, port: u16, key: &PublicKey) -> anyhow::Result<bool> {
    let path = known_hosts_path().ok_or_else(|| anyhow::anyhow!("cannot locate home directory"))?;
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
    let session_key = (host.to_string(), port, fingerprint.clone());
    if app.state::<AppState>().accepted_host_keys.lock().unwrap().contains(&session_key) {
        return Ok(true);
    }
    let (status, changed_line) = match keys::check_known_hosts_path(host, port, key, &path) {
        Ok(true) => return Ok(true),
        Ok(false) => ("unknown", None),
        Err(keys::Error::KeyChanged { line }) => ("changed", Some(line)),
        Err(_) => ("unknown", None),
    };

    let request_id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    app.state::<AppState>().hostkey_waiters.lock().unwrap().insert(request_id.clone(), tx);
    app.emit(
        "hostkey-prompt",
        HostKeyPrompt {
            request_id: request_id.clone(),
            host: host.to_string(),
            port,
            key_type: key.algorithm().as_str().to_string(),
            fingerprint,
            status,
        },
    )?;

    let decision = match tokio::time::timeout(Duration::from_secs(300), rx).await {
        Ok(Ok(d)) => d,
        _ => {
            app.state::<AppState>().hostkey_waiters.lock().unwrap().remove(&request_id);
            return Ok(false);
        }
    };
    if !decision.accept {
        return Ok(false);
    }
    app.state::<AppState>().accepted_host_keys.lock().unwrap().insert(session_key);
    if decision.remember {
        if let Some(line) = changed_line {
            remove_known_hosts_line(&path, line)?;
        }
        keys::known_hosts::learn_known_hosts_path(host, port, key, &path)?;
    }
    Ok(true)
}

/// Removes a 1-based line from known_hosts (used when the user accepts a changed key).
fn remove_known_hosts_line(path: &PathBuf, line: usize) -> anyhow::Result<()> {
    let text = std::fs::read_to_string(path)?;
    let kept: Vec<&str> = text
        .split_inclusive('\n')
        .enumerate()
        .filter(|(i, _)| i + 1 != line)
        .map(|(_, l)| l)
        .collect();
    std::fs::write(path, kept.concat())?;
    Ok(())
}

// ───────────────────────── connecting ─────────────────────────

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConnInfo {
    pub conn_id: String,
    pub label: String,
    pub session_id: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    pub session_id: Option<String>,
    pub profile: Option<SessionProfile>,
    pub password: Option<String>,
    pub passphrase: Option<String>,
}

#[derive(Default, Clone)]
struct Secrets {
    password: Option<String>,
    passphrase: Option<String>,
}

fn config() -> Arc<client::Config> {
    Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        inactivity_timeout: None,
        nodelay: true,
        // 16 MiB per-channel window (default 2 MiB caps SFTP throughput at ~2 MiB per round trip)
        window_size: 16 * 1024 * 1024,
        ..Default::default()
    })
}

fn conn_err(e: anyhow::Error) -> String {
    let s = format!("{e:#}");
    if s.contains("UnknownKey") || s.to_lowercase().contains("unknown key") {
        "Host key was rejected".into()
    } else {
        s
    }
}

type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Connects + authenticates `profile`, going through its jump host chain if any.
fn establish<'a>(
    app: &'a AppHandle,
    profile: &'a SessionProfile,
    secrets: Secrets,
    session_id: Option<String>,
    depth: u8,
) -> BoxFut<'a, Result<Arc<Conn>, String>> {
    Box::pin(async move {
        let conn_id = uuid::Uuid::new_v4().to_string();
        let routes: RemoteRoutes = Default::default();
        let handler = Client {
            app: app.clone(),
            conn_id: conn_id.clone(),
            host: profile.host.clone(),
            port: profile.port,
            remote_routes: routes.clone(),
        };

        let jump_id = profile.jump_session_id.clone().filter(|s| !s.trim().is_empty());
        let (mut handle, jump) = if let Some(jid) = jump_id {
            if depth >= 4 {
                return Err("jump host chain is too deep (is there a loop?)".into());
            }
            let (jp, jpw, jpp) = store::load_with_secrets(&jid)?;
            let jconn = establish(app, &jp, Secrets { password: jpw, passphrase: jpp }, Some(jid), depth + 1)
                .await
                .map_err(|e| {
                    if e.starts_with(AUTH_REQUIRED) {
                        format!(
                            "Jump host '{}' needs a saved password/passphrase — open that session's settings and save it",
                            jp.name
                        )
                    } else {
                        format!("jump host '{}': {e}", jp.name)
                    }
                })?;
            let ch = jconn
                .handle
                .channel_open_direct_tcpip(profile.host.clone(), profile.port as u32, "127.0.0.1", 0)
                .await
                .map_err(|e| format!("jump host could not reach {}:{}: {e}", profile.host, profile.port))?;
            let h = client::connect_stream(config(), ch.into_stream(), handler).await.map_err(conn_err)?;
            (h, Some(jconn))
        } else {
            let h = tokio::time::timeout(
                Duration::from_secs(20),
                client::connect(config(), (profile.host.as_str(), profile.port), handler),
            )
            .await
            .map_err(|_| format!("connection to {}:{} timed out", profile.host, profile.port))?
            .map_err(conn_err)?;
            (h, None)
        };

        authenticate(&mut handle, profile, &secrets).await?;

        Ok(Arc::new(Conn {
            id: conn_id,
            label: format!("{}@{}:{}", profile.username, profile.host, profile.port),
            session_id,
            startup_command: profile.startup_command.clone(),
            handle: Arc::new(handle),
            remote_routes: routes,
            _jump: jump,
        }))
    })
}

fn expand_tilde(p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(p)
}

async fn authenticate(h: &mut Handle<Client>, p: &SessionProfile, s: &Secrets) -> Result<(), String> {
    let user = p.username.clone();
    match p.auth.as_str() {
        "key" => {
            let path = p
                .key_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or("no private key file is set for this session")?;
            let path = expand_tilde(path);
            let text = std::fs::read_to_string(&path).map_err(|e| format!("cannot read key {}: {e}", path.display()))?;
            let key = match keys::decode_secret_key(&text, s.passphrase.as_deref()) {
                Ok(k) => k,
                Err(keys::Error::KeyIsEncrypted) => {
                    return Err(format!("{AUTH_REQUIRED}passphrase:Key {} is protected by a passphrase", path.display()));
                }
                Err(e) if s.passphrase.is_some() => {
                    return Err(format!("{AUTH_REQUIRED}passphrase:Wrong passphrase for {} ({e})", path.display()));
                }
                Err(e) => return Err(format!("cannot load key {}: {e}", path.display())),
            };
            let hash = h.best_supported_rsa_hash().await.map_err(es)?.flatten();
            let res = h
                .authenticate_publickey(user.clone(), PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(es)?;
            if res.success() {
                return Ok(());
            }
            if let Some(pw) = &s.password {
                if try_password(h, &user, pw).await? == PwOutcome::Ok {
                    return Ok(());
                }
            }
            Err(format!(
                "The server rejected the key {} (is its public key in ~/.ssh/authorized_keys for '{user}'?)",
                path.display()
            ))
        }
        "agent" => {
            if agent_auth(h, &user).await? {
                return Ok(());
            }
            if let Some(pw) = &s.password {
                if try_password(h, &user, pw).await? == PwOutcome::Ok {
                    return Ok(());
                }
            }
            Err("No key offered by the SSH agent (Windows OpenSSH agent / Pageant) was accepted".into())
        }
        _ => {
            let Some(pw) = &s.password else {
                return Err(format!("{AUTH_REQUIRED}password:Password for {user}@{}", p.host));
            };
            match try_password(h, &user, pw).await? {
                PwOutcome::Ok => Ok(()),
                PwOutcome::Wrong => Err(format!("{AUTH_REQUIRED}password:Wrong password for {user}@{}", p.host)),
                // re-prompting can't help here, so this is a plain error
                PwOutcome::NotAllowed(allowed) => Err(format!(
                    "{}@{} does not accept password logins (server allows: {allowed}).{} Use a key instead,                      or enable PasswordAuthentication in the server's sshd_config.",
                    user,
                    p.host,
                    if user == "root" { " Root password logins are often disabled (PermitRootLogin prohibit-password)." } else { "" }
                )),
                PwOutcome::Partial(next) => Err(format!(
                    "Password accepted, but the server requires additional authentication ({next}) — not supported yet"
                )),
            }
        }
    }
}

#[derive(Debug, PartialEq)]
enum PwOutcome {
    Ok,
    /// password (or keyboard-interactive) was tried and rejected
    Wrong,
    /// the server doesn't offer password / keyboard-interactive at all; lists what it does allow
    NotAllowed(String),
    /// accepted, but more factors are needed (2FA); lists the next methods
    Partial(String),
}

fn method_list(m: &russh::MethodSet) -> String {
    let names: Vec<&'static str> = m.iter().map(<&'static str>::from).collect();
    if names.is_empty() { "none".into() } else { names.join(", ") }
}

fn offers(m: &russh::MethodSet, name: &str) -> bool {
    m.iter().any(|k| <&'static str>::from(k) == name)
}

async fn try_password(h: &mut Handle<Client>, user: &str, pw: &str) -> Result<PwOutcome, String> {
    let methods = match h.authenticate_password(user, pw).await.map_err(es)? {
        russh::client::AuthResult::Success => return Ok(PwOutcome::Ok),
        russh::client::AuthResult::Failure { partial_success: true, remaining_methods } => {
            return Ok(PwOutcome::Partial(method_list(&remaining_methods)));
        }
        russh::client::AuthResult::Failure { remaining_methods, .. } => remaining_methods,
    };
    let kbd = offers(&methods, "keyboard-interactive");
    if !kbd {
        return Ok(if offers(&methods, "password") {
            PwOutcome::Wrong
        } else {
            PwOutcome::NotAllowed(method_list(&methods))
        });
    }
    // Many servers only allow keyboard-interactive; answer every prompt with the password.
    let mut resp = h
        .authenticate_keyboard_interactive_start(user, None::<String>)
        .await
        .map_err(es)?;
    for _ in 0..5 {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(PwOutcome::Ok),
            KeyboardInteractiveAuthResponse::Failure { partial_success: true, remaining_methods } => {
                return Ok(PwOutcome::Partial(method_list(&remaining_methods)));
            }
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(PwOutcome::Wrong),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let answers = prompts.iter().map(|_| pw.to_string()).collect();
                resp = h.authenticate_keyboard_interactive_respond(answers).await.map_err(es)?;
            }
        }
    }
    Ok(PwOutcome::Wrong)
}

async fn agent_auth(h: &mut Handle<Client>, user: &str) -> Result<bool, String> {
    #[cfg(windows)]
    {
        if let Ok(mut agent) = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await {
            if try_agent(h, user, &mut agent).await {
                return Ok(true);
            }
        }
        if let Ok(mut agent) = AgentClient::connect_pageant().await {
            if try_agent(h, user, &mut agent).await {
                return Ok(true);
            }
        }
        Ok(false)
    }
    #[cfg(not(windows))]
    {
        if let Ok(mut agent) = AgentClient::connect_env().await {
            return Ok(try_agent(h, user, &mut agent).await);
        }
        Ok(false)
    }
}

async fn try_agent<R>(h: &mut Handle<Client>, user: &str, agent: &mut AgentClient<R>) -> bool
where
    R: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let Ok(ids) = agent.request_identities().await else { return false };
    let hash = h.best_supported_rsa_hash().await.ok().flatten().flatten();
    for id in ids {
        let AgentIdentity::PublicKey { key, .. } = id else { continue };
        if let Ok(r) = h.authenticate_publickey_with(user, key, hash, agent).await {
            if r.success() {
                return true;
            }
        }
    }
    false
}

/// Removes a connection from the registry and tears down everything attached to it.
/// Idempotent: returns None if it was already gone.
pub fn cleanup_conn(app: &AppHandle, conn_id: &str, reason: &str) -> Option<Arc<Conn>> {
    let state = app.state::<AppState>();
    let conn = state.conns.lock().unwrap().remove(conn_id)?;
    {
        let mut terms = state.terms.lock().unwrap();
        for t in terms.values().filter(|t| t.conn_id == conn_id) {
            let _ = t.tx.send(TermCmd::Close);
        }
        terms.retain(|_, t| t.conn_id != conn_id);
    }
    forward::stop_all_for_conn(&app.state::<ForwardState>(), conn_id);
    sftp::close_all_for_conn(&app.state::<SftpState>(), conn_id);
    let _ = app.emit("conn-closed", json!({ "connId": conn_id, "reason": reason }));
    Some(conn)
}

#[tauri::command]
pub async fn ssh_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    fw: State<'_, ForwardState>,
    req: ConnectRequest,
) -> Result<ConnInfo, String> {
    let (profile, mut secrets, session_id) = match (req.session_id.filter(|s| !s.is_empty()), req.profile) {
        (Some(id), _) => {
            let (p, password, passphrase) = store::load_with_secrets(&id)?;
            (p, Secrets { password, passphrase }, Some(id))
        }
        (None, Some(p)) => (p, Secrets::default(), None),
        (None, None) => return Err("nothing to connect to".into()),
    };
    if req.password.is_some() {
        secrets.password = req.password;
    }
    if req.passphrase.is_some() {
        secrets.passphrase = req.passphrase;
    }
    if profile.host.trim().is_empty() {
        return Err("host is empty".into());
    }
    if profile.username.trim().is_empty() {
        return Err("username is empty".into());
    }

    let conn = establish(&app, &profile, secrets, session_id.clone(), 0).await?;
    state.conns.lock().unwrap().insert(conn.id.clone(), conn.clone());

    for spec in profile.forwards.iter().filter(|f| f.auto_start) {
        if let Err(e) = forward::start_forward(&state, &fw, &conn.id, spec.clone()).await {
            let _ = app.emit("forward-error", json!({ "connId": conn.id, "forwardId": spec.id, "error": e }));
        }
    }

    Ok(ConnInfo { conn_id: conn.id.clone(), label: conn.label.clone(), session_id })
}

#[tauri::command]
pub async fn ssh_disconnect(app: AppHandle, conn_id: String) -> Result<(), String> {
    if let Some(conn) = cleanup_conn(&app, &conn_id, "disconnected") {
        let _ = conn.handle.disconnect(Disconnect::ByApplication, "bye", "en").await;
    }
    Ok(())
}

#[tauri::command]
pub async fn conn_list(state: State<'_, AppState>) -> Result<Vec<ConnInfo>, String> {
    Ok(state
        .conns
        .lock()
        .unwrap()
        .values()
        .map(|c| ConnInfo { conn_id: c.id.clone(), label: c.label.clone(), session_id: c.session_id.clone() })
        .collect())
}

#[tauri::command]
pub async fn ssh_hostkey_respond(
    state: State<'_, AppState>,
    request_id: String,
    accept: bool,
    remember: bool,
) -> Result<(), String> {
    if let Some(tx) = state.hostkey_waiters.lock().unwrap().remove(&request_id) {
        let _ = tx.send(HostKeyDecision { accept, remember });
    }
    Ok(())
}

// ───────────────────────── terminals ─────────────────────────

#[tauri::command]
pub async fn term_open(
    app: AppHandle,
    state: State<'_, AppState>,
    conn_id: String,
    cols: u32,
    rows: u32,
    run_startup: bool,
    on_data: IpcChannel<InvokeResponseBody>,
) -> Result<String, String> {
    let conn = state.conn(&conn_id)?;
    let ch = conn.handle.channel_open_session().await.map_err(es)?;
    ch.request_pty(false, "xterm-256color", cols.max(2), rows.max(2), 0, 0, &[])
        .await
        .map_err(es)?;
    ch.request_shell(false).await.map_err(es)?;
    let (mut read, write) = ch.split();

    let term_id = uuid::Uuid::new_v4().to_string();
    let (tx, mut rx) = mpsc::unbounded_channel::<TermCmd>();
    state.terms.lock().unwrap().insert(term_id.clone(), Term { conn_id: conn_id.clone(), tx: tx.clone() });

    // writer task: strictly ordered input / resize / close
    tokio::spawn(async move {
        while let Some(cmd) = rx.recv().await {
            let r = match cmd {
                TermCmd::Data(d) => write.data_bytes(d).await,
                TermCmd::Resize(c, r) => write.window_change(c.max(2), r.max(2), 0, 0).await,
                TermCmd::Close => {
                    let _ = write.eof().await;
                    let _ = write.close().await;
                    break;
                }
            };
            if r.is_err() {
                break;
            }
        }
    });

    if run_startup {
        if let Some(cmd) = conn.startup_command.clone().filter(|c| !c.trim().is_empty()) {
            let tx = tx.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(400)).await;
                let mut s = cmd.replace("\r\n", "\r").replace('\n', "\r");
                if !s.ends_with('\r') {
                    s.push('\r');
                }
                let _ = tx.send(TermCmd::Data(s.into_bytes()));
            });
        }
    }

    // reader task: remote output -> UI
    let tid = term_id.clone();
    tokio::spawn(async move {
        let mut exit_status: Option<u32> = None;
        while let Some(msg) = read.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    if on_data.send(InvokeResponseBody::Raw(data.to_vec())).is_err() {
                        break;
                    }
                }
                ChannelMsg::ExitStatus { exit_status: s } => exit_status = Some(s),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        let state = app.state::<AppState>();
        if let Some(t) = state.terms.lock().unwrap().remove(&tid) {
            let _ = t.tx.send(TermCmd::Close);
        }
        let _ = app.emit("term-exit", json!({ "termId": tid, "exitStatus": exit_status }));
    });

    Ok(term_id)
}

fn term_tx(state: &AppState, term_id: &str) -> Result<mpsc::UnboundedSender<TermCmd>, String> {
    state
        .terms
        .lock()
        .unwrap()
        .get(term_id)
        .map(|t| t.tx.clone())
        .ok_or_else(|| "terminal is closed".to_string())
}

// term_write / term_resize are *sync* commands on purpose: Tauri runs them in arrival
// order, and they only enqueue, so keystrokes can never be reordered.
#[tauri::command]
pub fn term_write(state: State<'_, AppState>, term_id: String, data: String) -> Result<(), String> {
    term_tx(&state, &term_id)?
        .send(TermCmd::Data(data.into_bytes()))
        .map_err(|_| "terminal is closed".to_string())
}

#[tauri::command]
pub fn term_resize(state: State<'_, AppState>, term_id: String, cols: u32, rows: u32) -> Result<(), String> {
    term_tx(&state, &term_id)?
        .send(TermCmd::Resize(cols, rows))
        .map_err(|_| "terminal is closed".to_string())
}

#[tauri::command]
pub fn term_close(state: State<'_, AppState>, term_id: String) -> Result<(), String> {
    if let Some(t) = state.terms.lock().unwrap().remove(&term_id) {
        let _ = t.tx.send(TermCmd::Close);
    }
    Ok(())
}
