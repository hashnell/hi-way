//! SSH core: connections, authentication (password / keyboard-interactive / private key incl.
//! Ed25519, ECDSA, RSA, PuTTY .ppk / agent), host-key verification against ~/.ssh/known_hosts,
//! jump hosts (ProxyJump), and PTY shell channels.

use std::borrow::Cow;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use russh::client::{self, Handle, KeyboardInteractiveAuthResponse, Msg, Session};
use russh::keys::agent::client::AgentClient;
use russh::keys::agent::AgentIdentity;
use russh::keys::{self, Algorithm, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use russh::{Channel, ChannelMsg, ChannelOpenFailure, Disconnect};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::ipc::{Channel as IpcChannel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, oneshot, watch};

use crate::forward::{self, ForwardState};
use crate::known_hosts::{self, same_key_type, KnownHost};
use crate::sftp::{self, SftpState};
use crate::state::{es, AppState, Conn, HostKeyDecision, RemoteRoutes, Term, TermCmd};
use crate::store::{self, Secret, SessionProfile};

/// Error prefix telling the UI to prompt for a secret and retry.
/// Full format: "AUTH_REQUIRED:password:<message>" or "AUTH_REQUIRED:passphrase:<message>".
pub const AUTH_REQUIRED: &str = "AUTH_REQUIRED:";
/// Error prefix: the server could not be reached, or the line broke before the log-in. Only then
/// does the UI try again by itself: repeating a refused log-in gets people locked out (fail2ban).
pub const UNREACHABLE: &str = "UNREACHABLE:";

// ───────────────────────── russh handler ─────────────────────────

pub struct Client {
    pub app: AppHandle,
    pub conn_id: String,
    pub host: String,
    pub port: u16,
    pub remote_routes: RemoteRoutes,
    /// true while the user is being asked about the host key (see `within`)
    pub asking: Arc<watch::Sender<bool>>,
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
    /// key types on record for this host when status is "changed"
    known_key_types: Vec<String>,
}

/// Rejects a channel the server opened although Hi-Way never asked for one.
async fn refuse(reply: client::ChannelOpenHandle) -> Result<(), anyhow::Error> {
    reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await;
    Ok(())
}

impl client::Handler for Client {
    type Error = anyhow::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let pubkey: PublicKey = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => PublicKey::from(cert.public_key().clone()),
        };
        verify_host_key(&self.app, &self.host, self.port, &pubkey, &self.asking).await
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

    // russh's defaults *accept* every server-initiated channel below. Hi-Way never requests
    // agent forwarding, X11, or streamlocal forwards, and a client has no business accepting
    // session / direct-tcpip channels from a server — refuse them like OpenSSH does.
    async fn server_channel_open_agent_forward(
        &mut self,
        _channel: Channel<Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_x11(
        &mut self,
        _channel: Channel<Msg>,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_direct_tcpip(
        &mut self,
        _channel: Channel<Msg>,
        _host_to_connect: &str,
        _port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_forwarded_streamlocal(
        &mut self,
        _channel: Channel<Msg>,
        _socket_path: &str,
        reply: client::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
    }

    async fn server_channel_open_direct_streamlocal(
        &mut self,
        _channel: Channel<Msg>,
        _socket_path: &str,
        reply: client::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        refuse(reply).await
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

/// Host-key algorithms to negotiate with `host`: the key types already in known_hosts first
/// (what OpenSSH does). A server we know by its RSA key then proves itself with that key
/// instead of offering a new Ed25519 key we would have to prompt about.
fn host_key_preference(host: &str, port: u16) -> Option<Vec<Algorithm>> {
    let known = known_hosts::known_algorithms(host, port, &known_hosts::default_path()?);
    if known.is_empty() {
        return None;
    }
    let (mut first, rest): (Vec<Algorithm>, Vec<Algorithm>) = russh::Preferred::DEFAULT
        .key
        .iter()
        .cloned()
        .partition(|a| known.iter().any(|k| same_key_type(k, a)));
    first.extend(rest);
    Some(first)
}

/// How long the host-key question may stay open.
const HOST_KEY_QUESTION: Duration = Duration::from_secs(300);

async fn verify_host_key(
    app: &AppHandle,
    host: &str,
    port: u16,
    key: &PublicKey,
    asking: &watch::Sender<bool>,
) -> anyhow::Result<bool> {
    let path = known_hosts::default_path().ok_or_else(|| anyhow::anyhow!("cannot locate home directory"))?;
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
    let status = known_hosts::classify(host, port, key, &path)
        .map_err(|e| anyhow::anyhow!("cannot check the host key of {host}:{port}, because {} cannot be read: {e}", path.display()))?;
    if status == KnownHost::Revoked {
        anyhow::bail!("the host key of {host}:{port} ({fingerprint}) is marked @revoked in {}", path.display());
    }
    let session_key = (host.to_lowercase(), port, fingerprint.clone());
    if status == KnownHost::Trusted || app.state::<AppState>().accepted_host_keys.lock().unwrap().contains(&session_key) {
        return Ok(true);
    }
    let (status_str, known_key_types) = match &status {
        KnownHost::Mismatch { known_types } => ("changed", known_types.clone()),
        _ => ("unknown", vec![]),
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
            status: status_str,
            known_key_types,
        },
    )?;

    asking.send_replace(true);
    let answer = tokio::time::timeout(HOST_KEY_QUESTION, rx).await;
    asking.send_replace(false);
    let Ok(Ok(decision)) = answer else {
        app.state::<AppState>().hostkey_waiters.lock().unwrap().remove(&request_id);
        anyhow::bail!("the question about the host key was not answered within {} minutes", HOST_KEY_QUESTION.as_secs() / 60);
    };
    if !decision.accept {
        return Ok(false);
    }
    app.state::<AppState>().accepted_host_keys.lock().unwrap().insert(session_key);
    if decision.remember {
        known_hosts::remember(host, port, key, &path)?;
    }
    Ok(true)
}

/// Rejects host names that could inject entries into known_hosts (whitespace, newlines,
/// known_hosts pattern syntax) or otherwise aren't a host name / IPv4 / IPv6 address.
fn validate_target(p: &SessionProfile) -> Result<(), String> {
    let ok_host = !p.host.is_empty()
        && p.host.len() <= 253
        && p.host.chars().all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '%'));
    if !ok_host {
        return Err(format!("{:?} is not a valid host name or IP address", p.host));
    }
    if p.username.chars().any(|c| c.is_control()) {
        return Err("the user name contains control characters".into());
    }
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

/// Carries the password / passphrase: deliberately not `Debug`, so it can't end up in a log.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    pub session_id: Option<String>,
    pub profile: Option<SessionProfile>,
    pub password: Option<Secret>,
    pub passphrase: Option<Secret>,
}

#[derive(Default, Clone)]
struct Secrets {
    password: Option<Secret>,
    passphrase: Option<Secret>,
}

fn config(host: &str, port: u16) -> Arc<client::Config> {
    let mut cfg = client::Config {
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        inactivity_timeout: None,
        nodelay: true,
        // 16 MiB per-channel window (default 2 MiB caps SFTP throughput at ~2 MiB per round trip)
        window_size: 16 * 1024 * 1024,
        ..Default::default()
    };
    if let Some(order) = host_key_preference(host, port) {
        cfg.preferred.key = Cow::Owned(order);
    }
    Arc::new(cfg)
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// Runs a connection attempt for at most `limit`, or None when it takes longer. The clock stands
/// still while the user is being asked about the host key: checking a fingerprint takes time, and
/// a connection that gives up meanwhile teaches people to accept without looking.
async fn within<T>(limit: Duration, asking: &watch::Sender<bool>, attempt: impl Future<Output = T>) -> Option<T> {
    let mut asking = asking.subscribe();
    let mut left = limit;
    tokio::pin!(attempt);
    loop {
        let paused = *asking.borrow_and_update();
        let since = Instant::now();
        tokio::select! {
            r = &mut attempt => return Some(r),
            () = tokio::time::sleep(left), if !paused => return None,
            Ok(()) = asking.changed() => {
                if !paused {
                    left = left.saturating_sub(since.elapsed());
                }
            }
        }
    }
}

fn conn_err(e: anyhow::Error) -> String {
    use russh::Error as E;
    let s = format!("{e:#}");
    match e.downcast_ref::<E>() {
        Some(E::UnknownKey) => "Host key was rejected".into(),
        Some(
            E::IO(_)
            | E::HUP
            | E::Disconnect
            | E::ConnectionTimeout
            | E::KeepaliveTimeout
            | E::InactivityTimeout
            | E::Elapsed(_)
            | E::SendError
            | E::RecvError,
        ) => format!("{UNREACHABLE}{s}"),
        _ => s,
    }
}

/// Says where an error came from; `UNREACHABLE` stays in front.
fn in_context(context: &str, e: &str) -> String {
    match e.strip_prefix(UNREACHABLE) {
        Some(e) => format!("{UNREACHABLE}{context}: {e}"),
        None => format!("{context}: {e}"),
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
        validate_target(profile)?;
        let conn_id = uuid::Uuid::new_v4().to_string();
        let routes: RemoteRoutes = Default::default();
        let asking = Arc::new(watch::Sender::new(false));
        let handler = Client {
            app: app.clone(),
            conn_id: conn_id.clone(),
            host: profile.host.clone(),
            port: profile.port,
            remote_routes: routes.clone(),
            asking: asking.clone(),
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
                        in_context(&format!("jump host '{}'", jp.name), &e)
                    }
                })?;
            let ch = jconn
                .handle
                .channel_open_direct_tcpip(profile.host.clone(), profile.port as u32, "127.0.0.1", 0)
                .await
                .map_err(|e| format!("{UNREACHABLE}jump host could not reach {}:{}: {e}", profile.host, profile.port))?;
            let cfg = config(&profile.host, profile.port);
            let h = within(CONNECT_TIMEOUT, &asking, client::connect_stream(cfg, ch.into_stream(), handler))
                .await
                .ok_or_else(|| format!("{UNREACHABLE}SSH handshake with {}:{} timed out", profile.host, profile.port))?
                .map_err(conn_err)?;
            (h, Some(jconn))
        } else {
            let h = within(
                CONNECT_TIMEOUT,
                &asking,
                client::connect(config(&profile.host, profile.port), (profile.host.as_str(), profile.port), handler),
            )
            .await
            .ok_or_else(|| format!("{UNREACHABLE}connection to {}:{} timed out", profile.host, profile.port))?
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
            let key = match keys::decode_secret_key(&text, s.passphrase.as_ref().map(|p| p.as_str())) {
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
                    "{}@{} does not accept password logins (server allows: {allowed}).{} Use a key instead, or enable PasswordAuthentication in the server's sshd_config.",
                    user,
                    p.host,
                    if user == "root" { " Root password logins are often disabled (PermitRootLogin prohibit-password)." } else { "" }
                )),
                PwOutcome::Partial(next) => Err(format!(
                    "Password accepted, but the server requires additional authentication ({next}) — not supported yet"
                )),
                PwOutcome::Prompt(prompt) => Err(format!(
                    "The server asks for more than a password ({prompt:?}) — interactive two-factor prompts are not supported yet"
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
    /// keyboard-interactive asked for something other than the password (e.g. an OTP code)
    Prompt(String),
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
    // Many servers only allow keyboard-interactive. Answer the password prompt with the password
    // — exactly once, and only a single hidden-input prompt: never echo-on prompts or follow-up
    // rounds (2FA / OTP codes, "Username:"), where the password would land in a wrong field and
    // possibly in the server's logs.
    let mut resp = h
        .authenticate_keyboard_interactive_start(user, None::<String>)
        .await
        .map_err(es)?;
    let mut sent = false;
    for _ in 0..8 {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(PwOutcome::Ok),
            KeyboardInteractiveAuthResponse::Failure { partial_success: true, remaining_methods } => {
                return Ok(PwOutcome::Partial(method_list(&remaining_methods)));
            }
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(PwOutcome::Wrong),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let answers = match prompts.as_slice() {
                    [] => vec![], // informational round, nothing to answer
                    [p] if !p.echo && !sent => {
                        sent = true;
                        vec![pw.to_string()]
                    }
                    [p, ..] => return Ok(PwOutcome::Prompt(p.prompt.trim().to_string())),
                };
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

/// How long a server may take to answer `conn_check`: Wi-Fi needs a moment after a sleep.
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);

/// Asks the server for a sign of life and closes the connection if none comes. For when the PC
/// wakes up: by themselves, keepalives take a minute and a half to notice a dead connection.
#[tauri::command]
pub async fn conn_check(app: AppHandle, state: State<'_, AppState>, conn_id: String) -> Result<(), String> {
    let conn = state.conn(&conn_id)?;
    if !matches!(tokio::time::timeout(CHECK_TIMEOUT, conn.handle.send_ping()).await, Ok(Ok(()))) {
        cleanup_conn(&app, &conn_id, "connection lost: no answer from the server");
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
    let waiter = state.hostkey_waiters.lock().unwrap().remove(&request_id);
    let sent = waiter.is_some_and(|tx| tx.send(HostKeyDecision { accept, remember }).is_ok());
    if accept && !sent {
        return Err("This connection attempt is over, so the key was not accepted. Connect again to get the question once more.".into());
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

#[cfg(test)]
mod tests {
    use super::*;

    struct TestServer;
    impl russh::server::Handler for TestServer {
        type Error = russh::Error;
    }

    /// Answers the host-key question after `think`; `asks` = tells the clock about it.
    struct SlowUser {
        think: Duration,
        asks: bool,
        asking: Arc<watch::Sender<bool>>,
    }
    impl client::Handler for SlowUser {
        type Error = russh::Error;
        async fn check_server_key(&mut self, _: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
            self.asking.send_replace(self.asks);
            tokio::time::sleep(self.think).await;
            self.asking.send_replace(false);
            Ok(true)
        }
    }

    /// A real handshake over a pipe, with `limit` for the connection.
    async fn handshake(limit: Duration, think: Duration, asks: bool) -> Option<bool> {
        let (a, b) = tokio::io::duplex(256 * 1024);
        let cfg = russh::server::Config { keys: vec![crate::keys::generate_private("ed25519").unwrap()], ..Default::default() };
        tokio::spawn(async move {
            if let Ok(s) = russh::server::run_stream(Arc::new(cfg), b, TestServer).await {
                let _ = s.await;
            }
        });
        let asking = Arc::new(watch::Sender::new(false));
        let user = SlowUser { think, asks, asking: asking.clone() };
        within(limit, &asking, client::connect_stream(Arc::new(client::Config::default()), a, user)).await.map(|r| r.is_ok())
    }

    #[tokio::test]
    async fn the_connect_clock_stops_while_the_host_key_question_is_open() {
        let (limit, think) = (Duration::from_secs(2), Duration::from_secs(4));
        let (asked, stalled) = tokio::join!(handshake(limit, think, true), handshake(limit, think, false));
        assert_eq!(asked, Some(true), "gave up although only the user was slow");
        assert_eq!(stalled, None, "a connection that hangs must still time out");
    }

    /// Connects like `Client`, but takes or leaves every host key.
    struct Anyone(bool);
    impl client::Handler for Anyone {
        type Error = anyhow::Error;
        async fn check_server_key(&mut self, _: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
            Ok(self.0)
        }
    }

    /// Hi-Way reconnects by itself only after an error that is marked `UNREACHABLE`.
    #[tokio::test]
    async fn a_server_that_is_away_is_worth_another_try_a_refused_host_key_is_not() {
        let connect = |port: u16, accept| async move {
            conn_err(client::connect(Arc::new(client::Config::default()), ("127.0.0.1", port), Anyone(accept)).await.err().unwrap())
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            drop(listener.accept().await.unwrap()); // starting up or shutting down: hangs up at once
            let cfg = russh::server::Config { keys: vec![crate::keys::generate_private("ed25519").unwrap()], ..Default::default() };
            let (stream, _) = listener.accept().await.unwrap();
            if let Ok(s) = russh::server::run_stream(Arc::new(cfg), stream, TestServer).await {
                let _ = s.await;
            }
        });
        let hung_up = connect(port, true).await;
        assert!(hung_up.starts_with(UNREACHABLE), "{hung_up}");
        assert_eq!(connect(port, false).await, "Host key was rejected");
        server.await.unwrap(); // nobody listens now
        let refused = connect(port, true).await;
        assert!(refused.starts_with(UNREACHABLE), "{refused}");
        assert!(in_context("jump host 'x'", &refused).starts_with("UNREACHABLE:jump host 'x': "));
        assert_eq!(in_context("jump host 'x'", "Host key was rejected"), "jump host 'x': Host key was rejected");
    }

    #[tokio::test]
    async fn time_before_and_after_the_question_counts() {
        let asking = watch::Sender::new(false);
        let ms = Duration::from_millis;
        let attempt = |after: u64| {
            let asking = &asking;
            async move {
                tokio::time::sleep(ms(600)).await;
                asking.send_replace(true);
                tokio::time::sleep(ms(1500)).await;
                asking.send_replace(false);
                tokio::time::sleep(ms(after)).await;
            }
        };
        assert!(within(ms(1000), &asking, attempt(50)).await.is_some());
        assert!(within(ms(1000), &asking, attempt(900)).await.is_none());
    }

    #[test]
    fn known_hosts_algorithms_are_preferred() {
        let rsa = vec![Algorithm::Rsa { hash: None }];
        let (first, _): (Vec<Algorithm>, Vec<Algorithm>) = russh::Preferred::DEFAULT
            .key
            .iter()
            .cloned()
            .partition(|a| rsa.iter().any(|k| same_key_type(k, a)));
        assert_eq!(first.len(), 3); // rsa-sha2-512, rsa-sha2-256, ssh-rsa
        assert!(!same_key_type(&Algorithm::Ed25519, &Algorithm::Rsa { hash: None }));
    }

    fn profile(host: &str, user: &str) -> SessionProfile {
        serde_json::from_value(json!({"id": "x", "name": "x", "host": host, "username": user, "auth": "password"})).unwrap()
    }

    #[test]
    fn targets_are_validated() {
        for ok in ["example.com", "10.0.0.5", "::1", "fe80::1%eth0", "my_host-01.lan", "bücher.de"] {
            assert!(validate_target(&profile(ok, "root")).is_ok(), "{ok}");
        }
        for bad in ["", "evil.com ssh-ed25519 AAAA", "a\ngithub.com", "*.example.com", "a,b", "|1|x", "[::1]:22", "host;id"] {
            assert!(validate_target(&profile(bad, "root")).is_err(), "{bad:?}");
        }
        assert!(validate_target(&profile("ok", "user@AD.CORP")).is_ok());
        assert!(validate_target(&profile("ok", "a\nb")).is_err());
    }
}
