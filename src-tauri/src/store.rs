//! Saved sessions + folders, kept in the encrypted vault (see vault.rs).
//! Secrets (password / key passphrase) are never sent back to the UI — it only sees
//! hasPassword/hasPassphrase.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::forward::ForwardSpec;
use crate::vault;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub folder_id: Option<String>,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub username: String,
    /// "password" | "key" | "agent"
    pub auth: String,
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub jump_session_id: Option<String>,
    #[serde(default)]
    pub startup_command: Option<String>,
    #[serde(default)]
    pub forwards: Vec<ForwardSpec>,
    #[serde(default)]
    pub color_tag: Option<String>,
    /// a production server: the UI frames it in red and asks before pasting or broadcasting
    #[serde(default)]
    pub production: bool,
    #[serde(default)]
    pub term: Option<serde_json::Value>,
    #[serde(default)]
    pub save_password: bool,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
}

fn default_port() -> u16 {
    22
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Store {
    pub folders: Vec<Folder>,
    pub sessions: Vec<SessionProfile>,
}

/// A saved password or key passphrase: wiped from memory when it is dropped.
pub type Secret = Zeroizing<String>;

/// A saved session as kept inside the (encrypted) vault: profile + secrets.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StoredSession {
    #[serde(flatten)]
    profile: SessionProfile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    password: Option<Secret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    passphrase: Option<Secret>,
}

impl StoredSession {
    /// Whether a password or key passphrase is saved with it.
    pub fn has_secret(&self) -> bool {
        self.password.is_some() || self.passphrase.is_some()
    }

    pub fn id(&self) -> &str {
        &self.profile.id
    }

    pub fn profile(&self) -> &SessionProfile {
        &self.profile
    }

    pub fn profile_mut(&mut self) -> &mut SessionProfile {
        &mut self.profile
    }
}

pub fn app_dir() -> Result<PathBuf, String> {
    let dir = dirs::config_dir()
        .ok_or("cannot locate the config directory")?
        .join("Hi-Way");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    Ok(dir)
}

fn same_target(a: &SessionProfile, b: &SessionProfile) -> bool {
    a.host.trim().eq_ignore_ascii_case(b.host.trim()) && a.port == b.port && a.username == b.username
}

fn public_view(s: &StoredSession) -> SessionProfile {
    let mut p = s.profile.clone();
    p.has_password = s.password.is_some();
    p.has_passphrase = s.passphrase.is_some();
    p
}

/// Loads a saved session with its secrets (password, passphrase). Backend-only.
pub fn load_with_secrets(id: &str) -> Result<(SessionProfile, Option<Secret>, Option<Secret>), String> {
    vault::read(|d| {
        let s = d
            .sessions
            .iter()
            .find(|s| s.profile.id == id)
            .ok_or_else(|| format!("saved session {id} not found"))?;
        Ok((public_view(s), s.password.clone(), s.passphrase.clone()))
    })?
}

#[tauri::command]
pub async fn store_load() -> Result<Store, String> {
    vault::read(|d| Store {
        folders: d.folders.clone(),
        sessions: d.sessions.iter().map(public_view).collect(),
    })
}

/// password/passphrase: None = keep existing, Some("") = clear, Some(x) = set (only when save_password).
#[tauri::command]
pub async fn store_upsert_session(
    mut session: SessionProfile,
    password: Option<Secret>,
    passphrase: Option<Secret>,
) -> Result<SessionProfile, String> {
    if session.id.trim().is_empty() {
        session.id = uuid::Uuid::new_v4().to_string();
    }
    vault::update(|d| {
        let idx = d.sessions.iter().position(|s| s.profile.id == session.id);
        let (mut pw, mut pp) = idx
            .map(|i| (d.sessions[i].password.clone(), d.sessions[i].passphrase.clone()))
            .unwrap_or((None, None));

        // A saved password belongs to the server it was saved for. If the session is retargeted
        // (host / port / user) without a new password, drop it instead of sending it to the new
        // server — otherwise anything able to edit a session could harvest saved passwords by
        // pointing it at a server it controls. (The key passphrase only unlocks a local file.)
        if let Some(i) = idx {
            if password.is_none() && !same_target(&d.sessions[i].profile, &session) {
                pw = None;
            }
        }

        if session.save_password {
            if let Some(p) = password {
                pw = Some(p).filter(|p| !p.is_empty());
            }
            if let Some(p) = passphrase {
                pp = Some(p).filter(|p| !p.is_empty());
            }
        } else {
            pw = None;
            pp = None;
        }

        let stored = StoredSession {
            profile: SessionProfile { has_password: false, has_passphrase: false, ..session },
            password: pw,
            passphrase: pp,
        };
        let view = public_view(&stored);
        match idx {
            Some(i) => d.sessions[i] = stored,
            None => d.sessions.push(stored),
        }
        Ok(view)
    })
}

#[tauri::command]
pub async fn store_delete_session(id: String) -> Result<(), String> {
    vault::update(|d| {
        d.sessions.retain(|s| s.profile.id != id);
        // sessions that used it as a jump host fall back to direct connections
        for s in d.sessions.iter_mut() {
            if s.profile.jump_session_id.as_deref() == Some(id.as_str()) {
                s.profile.jump_session_id = None;
            }
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn store_set_folders(folders: Vec<Folder>) -> Result<(), String> {
    vault::update(|d| {
        // sessions in folders that no longer exist move to the root
        for s in d.sessions.iter_mut() {
            if let Some(fid) = &s.profile.folder_id {
                if !folders.iter().any(|x| &x.id == fid) {
                    s.profile.folder_id = None;
                }
            }
        }
        d.folders = folders;
        Ok(())
    })
}

#[cfg(test)]
mod target_tests {
    use super::*;

    fn p(host: &str, port: u16, user: &str) -> SessionProfile {
        serde_json::from_value(serde_json::json!({"id": "x", "name": "x", "host": host, "port": port, "username": user, "auth": "password"}))
            .unwrap()
    }

    #[test]
    fn retargeting_is_detected() {
        assert!(same_target(&p("Srv.Example", 22, "me"), &p("srv.example", 22, "me")));
        assert!(!same_target(&p("srv.example", 22, "me"), &p("evil.example", 22, "me")));
        assert!(!same_target(&p("srv.example", 22, "me"), &p("srv.example", 2222, "me")));
        assert!(!same_target(&p("srv.example", 22, "me"), &p("srv.example", 22, "root")));
    }
}
