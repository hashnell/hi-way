//! SSH key management: generate (Ed25519 by default, ECDSA P-256, RSA 4096), inspect,
//! list ~/.ssh, and install a public key into a server's authorized_keys.

use std::path::{Path, PathBuf};

use russh::keys::ssh_key::private::{EcdsaKeypair, Ed25519Keypair, KeypairData, RsaKeypair};
use russh::keys::ssh_key::{EcdsaCurve, LineEnding, PrivateKey, PublicKey};
use russh::keys::HashAlg;
use russh::ChannelMsg;
use serde::Serialize;
use tauri::State;

use crate::state::{es, AppState};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    pub private_path: String,
    pub public_path: String,
    pub public_key: String,
    pub fingerprint: String,
    pub algorithm: String,
    pub encrypted: bool,
}

fn ssh_dir() -> Result<PathBuf, String> {
    Ok(dirs::home_dir().ok_or("cannot locate home directory")?.join(".ssh"))
}

fn pub_path_for(private: &Path) -> PathBuf {
    let mut s = private.as_os_str().to_owned();
    s.push(".pub");
    PathBuf::from(s)
}

fn describe(private_path: &Path, public: &PublicKey, encrypted: bool) -> Result<KeyInfo, String> {
    Ok(KeyInfo {
        private_path: private_path.display().to_string(),
        public_path: pub_path_for(private_path).display().to_string(),
        public_key: public.to_openssh().map_err(es)?,
        fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
        algorithm: public.algorithm().as_str().to_string(),
        encrypted,
    })
}

fn generate_private(algorithm: &str) -> Result<PrivateKey, String> {
    let mut rng = rand::rng();
    let data: KeypairData = match algorithm {
        "ed25519" => Ed25519Keypair::random(&mut rng).into(),
        "ecdsa-p256" => EcdsaKeypair::random(&mut rng, EcdsaCurve::NistP256).map_err(es)?.into(),
        "rsa-4096" => RsaKeypair::random(&mut rng, 4096).map_err(es)?.into(),
        other => return Err(format!("unsupported key algorithm '{other}'")),
    };
    PrivateKey::new(data, "").map_err(es)
}

#[tauri::command]
pub async fn key_generate(
    algorithm: String,
    path: String,
    comment: String,
    passphrase: Option<String>,
    overwrite: bool,
) -> Result<KeyInfo, String> {
    let private_path = PathBuf::from(path.trim());
    if private_path.as_os_str().is_empty() {
        return Err("choose where to save the key".into());
    }
    let public_path = pub_path_for(&private_path);
    if !overwrite && (private_path.exists() || public_path.exists()) {
        return Err(format!("{} already exists", private_path.display()));
    }
    if let Some(dir) = private_path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }

    // RSA-4096 generation takes a moment; keep it off the async runtime threads.
    let (private, public) = tokio::task::spawn_blocking(move || -> Result<(PrivateKey, PublicKey), String> {
        let mut key = generate_private(&algorithm)?;
        key.set_comment(comment.as_str());
        let public = key.public_key().clone();
        let key = match passphrase.filter(|p| !p.is_empty()) {
            Some(p) => key.encrypt(&mut rand::rng(), p).map_err(es)?,
            None => key,
        };
        Ok((key, public))
    })
    .await
    .map_err(es)??;

    let pem = private.to_openssh(LineEnding::LF).map_err(es)?;
    std::fs::write(&private_path, pem.as_bytes())
        .map_err(|e| format!("cannot write {}: {e}", private_path.display()))?;
    let line = format!("{}\n", public.to_openssh().map_err(es)?);
    std::fs::write(&public_path, line).map_err(|e| format!("cannot write {}: {e}", public_path.display()))?;

    describe(&private_path, &public, private.is_encrypted())
}

/// Describe a private key (OpenSSH or PuTTY .ppk) or a .pub file. No passphrase needed:
/// OpenSSH keys keep the public half unencrypted.
#[tauri::command]
pub async fn key_inspect(path: String) -> Result<KeyInfo, String> {
    inspect(Path::new(path.trim()))
}

fn inspect(path: &Path) -> Result<KeyInfo, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let trimmed = text.trim();

    // public key file
    if !trimmed.starts_with("-----") && !trimmed.starts_with("PuTTY-User-Key-File") {
        let public = PublicKey::from_openssh(trimmed).map_err(|e| format!("not an SSH key: {e}"))?;
        let private = path.with_extension("");
        let private = if path.extension().is_some_and(|e| e == "pub") { private } else { path.to_path_buf() };
        return describe(&private, &public, false);
    }

    match PrivateKey::from_openssh(trimmed) {
        Ok(k) => {
            // Encrypted OpenSSH keys keep the comment inside the encrypted part;
            // prefer the matching .pub file, which still has it.
            if k.is_encrypted() {
                if let Ok(p) = std::fs::read_to_string(pub_path_for(path)) {
                    if let Ok(public) = PublicKey::from_openssh(p.trim()) {
                        if public.key_data() == k.public_key().key_data() {
                            return describe(path, &public, true);
                        }
                    }
                }
            }
            describe(path, k.public_key(), k.is_encrypted())
        }
        Err(openssh_err) => match russh::keys::decode_secret_key(trimmed, None) {
            // PEM (PKCS#1/PKCS#8) or unencrypted .ppk
            Ok(k) => describe(path, k.public_key(), false),
            Err(russh::keys::Error::KeyIsEncrypted) => {
                // encrypted legacy format: public half may sit next to it
                let pub_file = pub_path_for(path);
                if let Ok(p) = std::fs::read_to_string(&pub_file) {
                    if let Ok(public) = PublicKey::from_openssh(p.trim()) {
                        return describe(path, &public, true);
                    }
                }
                Err("encrypted key in a legacy format — its type is only known after unlocking".into())
            }
            Err(_) => Err(format!("not a supported private key: {openssh_err}")),
        },
    }
}

#[tauri::command]
pub async fn key_list_default() -> Result<Vec<KeyInfo>, String> {
    let dir = ssh_dir()?;
    let Ok(entries) = std::fs::read_dir(&dir) else { return Ok(vec![]) };
    const SKIP: [&str; 5] = ["known_hosts", "known_hosts.old", "config", "authorized_keys", "environment"];
    let mut keys: Vec<KeyInfo> = entries
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            !name.ends_with(".pub") && !SKIP.contains(&name) && std::fs::metadata(p).map(|m| m.len() < 64 * 1024).unwrap_or(false)
        })
        .filter_map(|p| inspect(&p).ok())
        .collect();
    let rank = |k: &KeyInfo| match k.algorithm.as_str() {
        "ssh-ed25519" => 0,
        a if a.starts_with("ecdsa") => 1,
        _ => 2,
    };
    keys.sort_by(|a, b| rank(a).cmp(&rank(b)).then(a.private_path.cmp(&b.private_path)));
    Ok(keys)
}

#[tauri::command]
pub async fn key_default_dir() -> Result<String, String> {
    let dir = ssh_dir()?;
    std::fs::create_dir_all(&dir).map_err(es)?;
    Ok(dir.display().to_string())
}

/// Append a public key to ~/.ssh/authorized_keys on the server (idempotent, fixes permissions).
#[tauri::command]
pub async fn key_install(state: State<'_, AppState>, conn_id: String, public_key: String) -> Result<(), String> {
    let key = public_key.trim().to_string();
    // validate: must parse, and must be safe inside single quotes
    PublicKey::from_openssh(&key).map_err(|e| format!("invalid public key: {e}"))?;
    if key.contains('\'') || key.contains('\n') || key.contains('\r') {
        return Err("public key contains characters that are not allowed".into());
    }
    let cmd = format!(
        "umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && chmod 700 ~/.ssh && \
         chmod 600 ~/.ssh/authorized_keys && (grep -qxF '{key}' ~/.ssh/authorized_keys || \
         printf '%s\\n' '{key}' >> ~/.ssh/authorized_keys)"
    );

    let conn = state.conn(&conn_id)?;
    let mut ch = conn.handle.channel_open_session().await.map_err(es)?;
    ch.exec(true, cmd).await.map_err(es)?;
    let mut stderr = Vec::new();
    let mut status = None;
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            ChannelMsg::Close | ChannelMsg::Eof if status.is_some() => break,
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    match status {
        Some(0) => Ok(()),
        Some(code) => Err(format!(
            "installing the key failed (exit {code}): {}",
            String::from_utf8_lossy(&stderr).trim()
        )),
        None => Err("server closed the channel without an exit status (is it a restricted shell?)".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ed25519_generate_encrypt_roundtrip() {
        let mut key = generate_private("ed25519").unwrap();
        key.set_comment("test@hi-way");
        let public = key.public_key().clone();
        assert_eq!(public.algorithm().as_str(), "ssh-ed25519");
        let enc = key.encrypt(&mut rand::rng(), "pw").unwrap();
        let pem = enc.to_openssh(LineEnding::LF).unwrap();
        let back = PrivateKey::from_openssh(pem.as_bytes()).unwrap();
        assert!(back.is_encrypted());
        assert_eq!(back.public_key().key_data(), public.key_data()); // public half readable without passphrase
        let dec = back.decrypt("pw").unwrap();
        assert_eq!(dec.public_key().key_data(), public.key_data());
        // russh can load it for authentication
        russh::keys::decode_secret_key(&pem, Some("pw")).unwrap();
    }

    #[test]
    fn ecdsa_generate() {
        let key = generate_private("ecdsa-p256").unwrap();
        assert!(key.public_key().algorithm().as_str().starts_with("ecdsa-sha2-nistp256"));
    }
}
