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

pub(crate) fn generate_private(algorithm: &str) -> Result<PrivateKey, String> {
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
    write_private_key(&private_path, pem.as_bytes())
        .map_err(|e| format!("cannot write {}: {e}", private_path.display()))?;
    let line = format!("{}\n", public.to_openssh().map_err(es)?);
    std::fs::write(&public_path, line).map_err(|e| format!("cannot write {}: {e}", public_path.display()))?;

    describe(&private_path, &public, private.is_encrypted())
}

/// Writes a private key that only the current user can read (as ssh-keygen does).
/// A plain write inherits the folder's permissions — outside the profile folder that is often
/// "Users: Read" (Windows) or 0644 (Unix), exposing the key to every local account; OpenSSH also
/// refuses to use such keys. The file is created fresh with the restricted permissions already
/// in place, so there is no window in which another user could open it.
fn write_private_key(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut f = create_owner_only(path)?;
    f.write_all(data)?;
    f.sync_all()
}

#[cfg(unix)]
fn create_owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

#[cfg(windows)]
fn create_owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    win_acl::create_owner_only(path)
}

#[cfg(windows)]
mod win_acl {
    use std::ffi::OsStr;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::path::Path;
    use std::ptr::null_mut;

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    fn wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(Some(0)).collect()
    }

    /// String SID ("S-1-5-21-…") of the user running Hi-Way.
    fn current_user_sid() -> io::Result<String> {
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut len = 0u32;
            GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
            // u64 storage: TOKEN_USER holds pointers and must be pointer-aligned
            let mut buf = vec![0u64; (len as usize).div_ceil(8)];
            let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len);
            let err = io::Error::last_os_error();
            CloseHandle(token);
            if ok == 0 {
                return Err(err);
            }
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut s: *mut u16 = null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut s) == 0 {
                return Err(io::Error::last_os_error());
            }
            let n = (0..).take_while(|&i| *s.add(i) != 0).count();
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(s, n));
            LocalFree(s.cast());
            Ok(sid)
        }
    }

    /// Creates `path` (must not exist) with a protected DACL: full control for the current
    /// user and SYSTEM only, nothing inherited — what OpenSSH for Windows expects of private keys.
    pub fn create_owner_only(path: &Path) -> io::Result<std::fs::File> {
        let sddl = wide(OsStr::new(&format!("D:P(A;;FA;;;{})(A;;FA;;;SY)", current_user_sid()?)));
        let path_w = wide(path.as_os_str());
        unsafe {
            let mut sd: PSECURITY_DESCRIPTOR = null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut sd, null_mut()) == 0 {
                return Err(io::Error::last_os_error());
            }
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd,
                bInheritHandle: 0,
            };
            let h = CreateFileW(path_w.as_ptr(), GENERIC_WRITE, 0, &sa, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, null_mut());
            let err = io::Error::last_os_error();
            LocalFree(sd);
            if h == INVALID_HANDLE_VALUE {
                return Err(err);
            }
            Ok(std::fs::File::from_raw_handle(h))
        }
    }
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

/// The public key as one canonical authorized_keys line that is safe to embed in single quotes
/// in the remote shell command. The key may come from a third party's .pub file, so its comment
/// is untrusted: besides `'`, a backslash escapes the closing quote in fish, and `!` triggers
/// history expansion in csh. Re-encoding the parsed key fixes the type and base64 parts; the
/// comment must stay within a conservative character set, which is literal in every common shell.
fn installable_key_line(public_key: &str) -> Result<String, String> {
    let parsed = PublicKey::from_openssh(public_key.trim()).map_err(|e| format!("invalid public key: {e}"))?;
    let line = parsed.to_openssh().map_err(es)?;
    let comment = std::str::from_utf8(parsed.comment().as_bytes()).map_err(|_| "the key comment is not valid UTF-8".to_string())?;
    let comment_ok = comment
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '@' | '.' | '_' | '-' | '+' | '=' | ':' | ',' | '/' | '(' | ')' | '#' | '~'));
    if !comment_ok {
        return Err(format!(
            "the key comment {comment:?} contains characters that can't be installed safely — edit the comment in the .pub file"
        ));
    }
    Ok(line)
}

/// The remote command that adds `key` (from `installable_key_line`) to ~/.ssh/authorized_keys.
/// A file without a line break at its end gets one first: the key would otherwise continue the
/// last line, which breaks both keys. No `$(…)` or `!`, which csh does not take.
fn install_command(key: &str) -> String {
    let f = "~/.ssh/authorized_keys";
    format!(
        "umask 077; mkdir -p ~/.ssh && touch {f} && chmod 700 ~/.ssh && chmod 600 {f} && \
         (grep -qxF -e '{key}' {f} || \
         ((tail -c 1 {f} | env LC_ALL=C grep -q . && echo >> {f}); printf '%s\\n' '{key}' >> {f}))"
    )
}

/// Append a public key to ~/.ssh/authorized_keys on the server (idempotent, fixes permissions).
#[tauri::command]
pub async fn key_install(state: State<'_, AppState>, conn_id: String, public_key: String) -> Result<(), String> {
    let key = installable_key_line(&public_key)?;
    let cmd = install_command(&key);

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
    fn install_line_rejects_shell_metacharacters() {
        let base = generate_private("ed25519").unwrap().public_key().to_openssh().unwrap();
        assert_eq!(installable_key_line(&format!("  {base} alice@laptop (work)\n")).unwrap(), format!("{base} alice@laptop (work)"));
        assert!(installable_key_line(&format!("{base} josé@büro")).is_ok());
        for evil in ["x'; rm -rf ~; '", r"x;id>/tmp/pwned;\", "x`id`", "x$(id)", "x!1", "x\"y", "a&b", "a|b", "a\tb"] {
            assert!(installable_key_line(&format!("{base} {evil}")).is_err(), "{evil:?} accepted");
        }
        assert!(installable_key_line("not a key").is_err());
    }

    /// Runs the real command in `sh` (comes with Git on Windows; skipped where there is none).
    #[test]
    fn installing_a_key_keeps_the_others_working() {
        let sh = |home: &std::path::Path, cmd: &str| {
            std::process::Command::new("sh").args(["-c", cmd]).env("HOME", home).output()
        };
        if sh(&std::env::temp_dir(), "command -v grep tail env").map_or(true, |o| !o.status.success()) {
            eprintln!("no sh here: skipped");
            return;
        }
        let line = |c: &str| format!("{} {c}", generate_private("ed25519").unwrap().public_key().to_openssh().unwrap());
        let (old, new) = (line("old@pc"), line("new key (work)"));
        for (before, want) in [
            (None, format!("{new}\n")),
            (Some(String::new()), format!("{new}\n")),
            (Some(format!("{old}\n")), format!("{old}\n{new}\n")),
            (Some(old.clone()), format!("{old}\n{new}\n")),
            (Some(format!("{old} josé")), format!("{old} josé\n{new}\n")), // ends in a byte that is no character by itself
            (Some(format!("{new}\n{old}")), format!("{new}\n{old}")), // there already: untouched
        ] {
            let home = std::env::temp_dir().join(format!("hiway-keytest-{}", uuid::Uuid::new_v4()));
            let file = home.join(".ssh").join("authorized_keys");
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            if let Some(b) = &before {
                std::fs::write(&file, b).unwrap();
            }
            for _ in 0..2 {
                let out = sh(&home, &install_command(&new)).unwrap();
                assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
                assert_eq!(std::fs::read_to_string(&file).unwrap(), want, "from {before:?}");
            }
            std::fs::remove_dir_all(&home).unwrap();
        }
    }

    #[test]
    fn private_keys_are_owner_only() {
        let dir = std::env::temp_dir().join(format!("hiway-keytest-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("id_test");
        std::fs::write(&p, b"old").unwrap(); // overwrite path: replaced, not reused with its old ACL
        write_private_key(&p, b"secret").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"secret");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
        #[cfg(windows)]
        {
            let out = std::process::Command::new("icacls").arg(&p).output().unwrap();
            let acl = String::from_utf8_lossy(&out.stdout);
            assert_eq!(acl.matches(":(F)").count(), 2, "expected exactly user + SYSTEM:\n{acl}");
            assert!(!acl.contains("(I)"), "ACL must not be inherited:\n{acl}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ecdsa_generate() {
        let key = generate_private("ecdsa-p256").unwrap();
        assert!(key.public_key().algorithm().as_str().starts_with("ecdsa-sha2-nistp256"));
    }
}
