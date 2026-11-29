//! Shared application state. Owned by the core (ssh.rs); other modules (sftp.rs,
//! forward.rs) only *read* connections through `AppState::conn`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use russh::client;
use tokio::sync::{mpsc, oneshot};

use crate::ssh::Client;

/// Routing table for remote (server -> local) port forwards.
/// Key: (address bound on server, port bound on server) -> (local dest host, local dest port).
/// forward.rs inserts/removes entries; the ssh::Client handler consults it when the
/// server opens a `forwarded-tcpip` channel. Lookups fall back to matching on port only.
pub type RemoteRoutes = Arc<Mutex<HashMap<(String, u32), (String, u16)>>>;

pub struct Conn {
    pub id: String,
    pub label: String,
    pub session_id: Option<String>,
    pub startup_command: Option<String>,
    pub handle: Arc<client::Handle<Client>>,
    pub remote_routes: RemoteRoutes,
    /// keeps the jump-host connection alive for as long as this connection lives
    pub _jump: Option<Arc<Conn>>,
}

/// Commands for a terminal's writer task. Going through one queue per terminal keeps
/// keystrokes / pastes strictly ordered.
pub enum TermCmd {
    Data(Vec<u8>),
    Resize(u32, u32),
    Close,
}

pub struct Term {
    pub conn_id: String,
    pub tx: mpsc::UnboundedSender<TermCmd>,
}

pub struct HostKeyDecision {
    pub accept: bool,
    pub remember: bool,
}

#[derive(Default)]
pub struct AppState {
    pub conns: Mutex<HashMap<String, Arc<Conn>>>,
    pub terms: Mutex<HashMap<String, Term>>,
    pub hostkey_waiters: Mutex<HashMap<String, oneshot::Sender<HostKeyDecision>>>,
    /// host keys the user accepted during this app run: (host, port, SHA256 fingerprint).
    /// "Accept once" lasts until Hi-Way exits, so retries/reconnects don't prompt again.
    pub accepted_host_keys: Mutex<HashSet<(String, u16, String)>>,
}

impl AppState {
    pub fn conn(&self, conn_id: &str) -> Result<Arc<Conn>, String> {
        self.conns
            .lock()
            .unwrap()
            .get(conn_id)
            .cloned()
            .ok_or_else(|| format!("connection {conn_id} not found"))
    }
}

/// Convert any displayable error into the String error type used by commands.
pub fn es<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}
