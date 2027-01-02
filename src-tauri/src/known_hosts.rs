//! ~/.ssh/known_hosts: which host keys are on record, and recording accepted ones.
//!
//! Read the way OpenSSH reads it: host names in any letter case, `*` / `?` patterns and `!`
//! exceptions, hashed names, spaces or tabs between the fields. russh's own reader compares
//! names literally and gives up on the whole file at the first entry it cannot read; a host
//! whose key had *changed* then looked like one never seen before, and the user got the mild
//! "unknown host" question instead of the warning.

use std::io::Write;
use std::path::{Path, PathBuf};

use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use russh::keys::{self, Algorithm, HashAlg, PublicKey};
use serde::Serialize;
use sha1::Sha1;
use sha2::{Digest, Sha256};

/// What known_hosts says about a presented host key.
#[derive(Debug, PartialEq)]
pub enum KnownHost {
    Trusted,
    /// no entry for this host at all
    Unknown,
    /// the host is on record, but with other key(s). Like OpenSSH, a key of a *different type*
    /// also counts: otherwise a man-in-the-middle could present e.g. an RSA key for a host whose
    /// Ed25519 key is known and get the mild "unknown host" prompt instead of the warning.
    /// `known_types` is empty when the entries on record cannot be read.
    Mismatch { known_types: Vec<String> },
    /// listed in an `@revoked` line: never acceptable
    Revoked,
}

pub fn default_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".ssh").join("known_hosts"))
}

/// Same key for known_hosts purposes: ssh-rsa / rsa-sha2-256 / rsa-sha2-512 all name one RSA key.
pub fn same_key_type(a: &Algorithm, b: &Algorithm) -> bool {
    matches!((a, b), (Algorithm::Rsa { .. }, Algorithm::Rsa { .. })) || a == b
}

/// Looks a presented key up. An error means the file is there but cannot be read: the caller
/// must not take that for "not on record".
pub fn classify(host: &str, port: u16, key: &PublicKey, path: &Path) -> std::io::Result<KnownHost> {
    let name = HostName::new(host, port);
    let (mut on_record, mut trusted) = (false, false);
    let mut known_types: Vec<String> = Vec::new();
    for raw in read(path)?.split(|b| *b == b'\n') {
        let text = String::from_utf8_lossy(raw);
        let Some(e) = Entry::parse(&text) else { continue };
        let same = e.key.as_ref().is_some_and(|k| k.key_data() == key.key_data());
        if e.marker == Some("@revoked") && same {
            return Ok(KnownHost::Revoked); // for any host
        }
        if e.marker.is_some() || !name.is_in(e.hosts) {
            continue;
        }
        on_record = true;
        trusted |= same;
        known_types.extend(e.key.map(|k| k.algorithm().as_str().to_string()));
    }
    if trusted {
        return Ok(KnownHost::Trusted);
    }
    if !on_record {
        return Ok(KnownHost::Unknown);
    }
    known_types.sort();
    known_types.dedup();
    Ok(KnownHost::Mismatch { known_types })
}

/// The types of the keys on record for a host.
pub fn known_algorithms(host: &str, port: u16, path: &Path) -> Vec<Algorithm> {
    let name = HostName::new(host, port);
    let Ok(bytes) = read(path) else { return vec![] };
    bytes
        .split(|b| *b == b'\n')
        .filter_map(|raw| {
            let text = String::from_utf8_lossy(raw);
            let e = Entry::parse(&text)?;
            if e.marker.is_some() || !name.is_in(e.hosts) {
                return None;
            }
            e.key.map(|k| k.algorithm())
        })
        .collect()
}

/// Records `key` for host:port. Entries that name this host with a different key of the same
/// type go (other key types stay, as with OpenSSH's UpdateHostKeys); an entry shared with other
/// hosts only loses this host's name, and patterns are left alone.
/// The file is rewritten atomically (temp file + rename) so a crash can't truncate it.
pub fn remember(host: &str, port: u16, key: &PublicKey, path: &Path) -> anyhow::Result<()> {
    let name = HostName::new(host, port);
    let before = read(path)?;
    let mut out: Vec<u8> = Vec::with_capacity(before.len() + 256);
    for raw in before.split_inclusive(|b| *b == b'\n') {
        out.extend(without_stale_name(raw, &name, key).as_deref().unwrap_or(raw));
    }
    let removed = out != before;
    let mut entry = format!("{} {}\n", name.lower, key.to_openssh()?);
    if !out.is_empty() && !out.ends_with(b"\n") {
        entry.insert(0, '\n');
    }
    if !removed {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut f = std::fs::OpenOptions::new().append(true).create(true).open(path)?;
        f.write_all(entry.as_bytes())?;
        return Ok(());
    }
    out.extend_from_slice(entry.as_bytes());
    replace_file(path, &out)?;
    Ok(())
}

fn replace_file(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("hiway-tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(contents)?;
        f.sync_all()?; // on disk before the rename, or a power cut can leave known_hosts empty
    }
    std::fs::rename(&tmp, path)
}

// ───────────────────────── looking through the file (Tools → Known hosts) ─────────────────────────

/// One line of the file, for the UI.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostEntry {
    /// stands for the line's exact text: what is removed is what was shown
    id: String,
    /// the names as written; empty when they are hashed
    hosts: Vec<String>,
    hashed: bool,
    /// "@revoked" | "@cert-authority"
    marker: Option<String>,
    /// None: not a key this version can read
    key_type: Option<String>,
    fingerprint: Option<String>,
    /// names of the saved sessions whose server this is: the only way to tell who a hashed name is
    sessions: Vec<String>,
}

fn line_id(raw: &[u8]) -> String {
    hex::encode(Sha256::digest(raw.trim_ascii_end()))
}

/// Every entry of the file, in its order; exact repeats once. `servers`: session name, host, port.
fn list(path: &Path, servers: &[(String, String, u16)]) -> std::io::Result<Vec<HostEntry>> {
    let servers: Vec<(&str, HostName)> = servers.iter().map(|(n, h, p)| (n.as_str(), HostName::new(h, *p))).collect();
    let mut seen = std::collections::HashSet::new();
    let mut found = Vec::new();
    for raw in read(path)?.split(|b| *b == b'\n') {
        let text = String::from_utf8_lossy(raw);
        let Some(e) = Entry::parse(&text) else { continue };
        let id = line_id(raw);
        if !seen.insert(id.clone()) {
            continue;
        }
        let hashed = e.hosts.starts_with("|1|");
        found.push(HostEntry {
            id,
            hosts: if hashed { vec![] } else { e.hosts.split(',').map(String::from).collect() },
            hashed,
            marker: e.marker.map(String::from),
            key_type: e.key.as_ref().map(|k| k.algorithm().as_str().to_string()),
            fingerprint: e.key.as_ref().map(|k| k.fingerprint(HashAlg::Sha256).to_string()),
            sessions: servers.iter().filter(|(_, h)| h.is_in(e.hosts)).map(|(n, _)| n.to_string()).collect(),
        });
    }
    Ok(found)
}

/// Removes the lines with these ids and leaves every other byte of the file as it is. Returns the
/// fingerprints of the keys that went.
fn remove(path: &Path, ids: &[String]) -> std::io::Result<Vec<String>> {
    let before = read(path)?;
    let (mut out, mut gone) = (Vec::with_capacity(before.len()), Vec::new());
    for raw in before.split_inclusive(|b| *b == b'\n') {
        let text = String::from_utf8_lossy(raw);
        match Entry::parse(&text).filter(|_| ids.contains(&line_id(raw))) {
            Some(e) => gone.push(e.key.map(|k| k.fingerprint(HashAlg::Sha256).to_string()).unwrap_or_default()),
            None => out.extend_from_slice(raw),
        }
    }
    if !gone.is_empty() {
        replace_file(path, &out)?;
    }
    Ok(gone)
}

fn file() -> Result<PathBuf, String> {
    default_path().ok_or_else(|| "cannot locate the home directory".into())
}

#[tauri::command]
pub async fn known_hosts_list() -> Result<Vec<HostEntry>, String> {
    let servers = crate::vault::read(|d| {
        d.sessions.iter().map(|s| s.profile()).map(|p| (p.name.clone(), p.host.trim().to_string(), p.port)).collect::<Vec<_>>()
    })?;
    let path = file()?;
    list(&path, &servers).map_err(|e| format!("{}: {e}", path.display()))
}

/// Removes entries by their `id`. Returns how many lines went.
#[tauri::command]
pub async fn known_hosts_remove(state: tauri::State<'_, crate::state::AppState>, ids: Vec<String>) -> Result<usize, String> {
    let path = file()?;
    let gone = remove(&path, &ids).map_err(|e| format!("{}: {e}", path.display()))?;
    // a key accepted in this run would otherwise go on being accepted without a question
    state.accepted_host_keys.lock().unwrap().retain(|(_, _, fingerprint)| !gone.contains(fingerprint));
    Ok(gone.len())
}

/// The file's contents; one that does not exist is empty.
fn read(path: &Path) -> std::io::Result<Vec<u8>> {
    match std::fs::read(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        r => r,
    }
}

/// `[@marker] <hosts> <key type> <base64 key> [comment]`
struct Entry<'a> {
    marker: Option<&'a str>,
    hosts: &'a str,
    /// None: not a key this version can read
    key: Option<PublicKey>,
}

impl<'a> Entry<'a> {
    fn parse(line: &'a str) -> Option<Entry<'a>> {
        let line = line.trim_start_matches('\u{feff}').trim(); // Notepad may put a BOM first
        if line.is_empty() || line.starts_with('#') {
            return None;
        }
        let mut f = line.split_ascii_whitespace();
        let mut hosts = f.next()?;
        let mut marker = None;
        if hosts.starts_with('@') {
            marker = Some(hosts);
            hosts = f.next()?;
        }
        let key = f.nth(1).and_then(|b64| keys::parse_public_key_base64(b64).ok());
        Some(Entry { marker, hosts, key })
    }
}

/// A host as known_hosts writes it: lower case, `[host]:port` unless the port is 22.
struct HostName {
    lower: String,
    /// as typed; hashed names may have been made from that
    typed: String,
}

impl HostName {
    fn new(host: &str, port: u16) -> Self {
        let typed = if port == 22 { host.to_string() } else { format!("[{host}]:{port}") };
        Self { lower: typed.to_lowercase(), typed }
    }

    /// Does a hosts field (`a,b`, `*.example,!x.example`, `|1|salt|hash`) cover this host?
    fn is_in(&self, hosts: &str) -> bool {
        let mut found = false;
        for p in hosts.split(',') {
            if let Some(except) = p.strip_prefix('!') {
                if wildcard(&except.to_lowercase(), &self.lower) {
                    return false;
                }
            } else {
                found = found || self.is_named(p) || wildcard(&p.to_lowercase(), &self.lower);
            }
        }
        found
    }

    /// Is `p` this very host's name (plain or hashed), not a pattern that happens to cover it?
    fn is_named(&self, p: &str) -> bool {
        match p.strip_prefix("|1|") {
            Some(h) => hashed_name_is(h, &self.lower) || hashed_name_is(h, &self.typed),
            None => p.trim_start_matches('\u{feff}').to_lowercase() == self.lower,
        }
    }
}

/// `<base64 salt>|<base64 HMAC-SHA1(salt, name)>`, from HashKnownHosts / `ssh-keygen -H`.
fn hashed_name_is(hashed: &str, name: &str) -> bool {
    let b64 = base64::engine::general_purpose::STANDARD;
    let Some((salt, hash)) = hashed.split_once('|') else { return false };
    let (Ok(salt), Ok(hash)) = (b64.decode(salt), b64.decode(hash)) else { return false };
    Hmac::<Sha1>::new_from_slice(&salt).is_ok_and(|m| m.chain_update(name).verify_slice(&hash).is_ok())
}

/// `*` = any text, `?` = any one character.
fn wildcard(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut i, mut j) = (0, 0);
    let mut star: Option<(usize, usize)> = None; // the last `*`, and how much of the text it takes
    while j < t.len() {
        if p.get(i) == Some(&'*') {
            star = Some((i, j));
            i += 1;
        } else if p.get(i).is_some_and(|c| *c == '?' || *c == t[j]) {
            i += 1;
            j += 1;
        } else if let Some((s, taken)) = star {
            star = Some((s, taken + 1));
            (i, j) = (s + 1, taken + 1);
        } else {
            return false;
        }
    }
    p[i..].iter().all(|c| *c == '*')
}

/// One line of the file (with its line break) without this host's name, if it records another
/// key of the same type for it: None = keep the line as it is, empty = drop it.
/// Works on bytes: whatever else the line holds stays exactly as it was.
fn without_stale_name(raw: &[u8], name: &HostName, key: &PublicKey) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(raw);
    let e = Entry::parse(&text)?;
    let k = e.key?;
    if e.marker.is_some() || !same_key_type(&k.algorithm(), &key.algorithm()) || k.key_data() == key.key_data() {
        return None;
    }
    if !name.is_in(e.hosts) {
        return None;
    }
    let start = raw.iter().position(|b| !b.is_ascii_whitespace())?;
    let end = start + raw[start..].iter().position(|b| b.is_ascii_whitespace())?;
    let all: Vec<&[u8]> = raw[start..end].split(|b| *b == b',').collect();
    let rest: Vec<&[u8]> = all.iter().copied().filter(|p| !name.is_named(&String::from_utf8_lossy(p))).collect();
    if rest.len() == all.len() {
        return None; // covered by a pattern only
    }
    if rest.iter().all(|p| p.starts_with(b"!")) {
        return Some(vec![]);
    }
    Some([&raw[..start], &rest.join(&b','), &raw[end..]].concat())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(alg: &str) -> PublicKey {
        crate::keys::generate_private(alg).unwrap().public_key().clone()
    }

    fn line(host: &str, k: &PublicKey) -> String {
        format!("{host} {}\n", k.to_openssh().unwrap())
    }

    /// A known_hosts file that is removed again at the end of the test.
    struct Temp(PathBuf);

    impl Temp {
        fn new(content: impl AsRef<[u8]>) -> Temp {
            let p = std::env::temp_dir().join(format!("hiway-kh-{}", uuid::Uuid::new_v4()));
            std::fs::write(&p, content).unwrap();
            Temp(p)
        }
        fn check(&self, host: &str, port: u16, k: &PublicKey) -> KnownHost {
            classify(host, port, k, &self.0).unwrap()
        }
        fn text(&self) -> String {
            String::from_utf8_lossy(&std::fs::read(&self.0).unwrap()).into_owned()
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn host_key_classification() {
        let (ed, ec, other_ed) = (key("ed25519"), key("ecdsa-p256"), key("ed25519"));
        let f = Temp::new(format!("{}{}", line("a.example", &ed), line("[b.example]:2222", &ed)));

        assert_eq!(f.check("a.example", 22, &ed), KnownHost::Trusted);
        assert_eq!(f.check("b.example", 2222, &ed), KnownHost::Trusted);
        assert_eq!(f.check("c.example", 22, &ed), KnownHost::Unknown);
        assert_eq!(f.check("b.example", 22, &ed), KnownHost::Unknown);
        // same type, different key: changed
        assert!(matches!(f.check("a.example", 22, &other_ed), KnownHost::Mismatch { .. }));
        // MITM presenting a *different key type* must also be flagged, not reported as "unknown"
        assert_eq!(f.check("a.example", 22, &ec), KnownHost::Mismatch { known_types: vec!["ssh-ed25519".into()] });
    }

    #[test]
    fn a_changed_key_is_noticed_however_the_entry_is_written() {
        let (old, new) = (key("ed25519"), key("ed25519"));
        let b64 = |k: &PublicKey| k.to_openssh().unwrap();
        let salted = {
            let m = Hmac::<Sha1>::new_from_slice(b"0123456789abcdefghij").unwrap().chain_update("host.example");
            let e = base64::engine::general_purpose::STANDARD;
            format!("|1|{}|{}", e.encode(b"0123456789abcdefghij"), e.encode(m.finalize().into_bytes()))
        };
        let plain = line("host.example", &old);
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("plain", plain.clone().into()),
            ("other case in the file", line("Host.Example", &old).into()),
            ("wildcard", line("*.example", &old).into()),
            ("single-character pattern", line("hos?.example", &old).into()),
            ("list", line("10.0.0.5,host.example,other", &old).into()),
            ("hashed", line(&salted, &old).into()),
            ("tabs", format!("host.example\t{}\n", b64(&old).replace(' ', "\t")).into()),
            ("several spaces, indented, CRLF", format!("  host.example   {}\r\n", b64(&old)).into()),
            ("no final line break", format!("host.example {}", b64(&old)).into()),
            ("byte order mark", format!("\u{feff}{plain}").into()),
            ("an unreadable entry for the host as well", format!("host.example ssh-ed25519 garbage\n{plain}").into()),
            ("a byte that is not UTF-8 before it", [b"# caf\xe9\nx\xff ssh-rsa AAAA\n".as_slice(), plain.as_bytes()].concat()),
        ];
        for (what, content) in cases {
            let f = Temp::new(content);
            for host in ["host.example", "HOST.Example"] {
                assert_eq!(f.check(host, 22, &old), KnownHost::Trusted, "{what}, typed {host}");
                assert_eq!(
                    f.check(host, 22, &new),
                    KnownHost::Mismatch { known_types: vec!["ssh-ed25519".into()] },
                    "{what}, typed {host}"
                );
            }
            assert_eq!(f.check("elsewhere.test", 22, &new), KnownHost::Unknown, "{what}");
            assert_eq!(known_algorithms("Host.example", 22, &f.0), [Algorithm::Ed25519], "{what}");
        }
    }

    #[test]
    fn a_host_with_only_an_unreadable_entry_is_not_unknown() {
        let f = Temp::new("host.example ssh-ed25519 AAAAgarbage\n");
        assert_eq!(f.check("host.example", 22, &key("ed25519")), KnownHost::Mismatch { known_types: vec![] });
    }

    #[test]
    fn a_file_that_cannot_be_read_is_an_error() {
        let missing = std::env::temp_dir().join(format!("hiway-kh-{}", uuid::Uuid::new_v4()));
        assert_eq!(classify("h", 22, &key("ed25519"), &missing).unwrap(), KnownHost::Unknown);
        // a folder in its place stands in for "no access"
        std::fs::create_dir_all(&missing).unwrap();
        assert!(classify("h", 22, &key("ed25519"), &missing).is_err());
        std::fs::remove_dir(&missing).unwrap();
    }

    #[test]
    fn exceptions_and_ports_in_patterns() {
        let k = key("ed25519");
        let f = Temp::new(format!("{}{}", line("*.example,!bad.example", &k), line("[*.lan]:2222", &k)));
        assert_eq!(f.check("ok.example", 22, &k), KnownHost::Trusted);
        assert_eq!(f.check("BAD.example", 22, &k), KnownHost::Unknown);
        assert_eq!(f.check("ok.example", 2222, &k), KnownHost::Unknown);
        assert_eq!(f.check("nas.lan", 2222, &k), KnownHost::Trusted);
        assert_eq!(f.check("nas.lan", 22, &k), KnownHost::Unknown);
    }

    #[test]
    fn wildcards() {
        for (p, t, want) in [
            ("*", "anything", true),
            ("*", "", true),
            ("a*c", "abbbc", true),
            ("a*c", "abbbcd", false),
            ("*.a.*.b", "x.a.y.a.z.b", true),
            ("??", "ab", true),
            ("??", "abc", false),
            ("", "a", false),
            ("a**", "a", true),
            ("host", "hosts", false),
        ] {
            assert_eq!(wildcard(p, t), want, "{p} / {t}");
        }
    }

    #[test]
    fn revoked_keys_are_refused() {
        let ed = key("ed25519");
        let revoked = format!("@revoked * {}\n", ed.to_openssh().unwrap());
        // before or after the host's own entry, and in a file that is not all UTF-8
        for content in [
            format!("{revoked}{}", line("a.example", &ed)).into_bytes(),
            format!("{}{revoked}", line("a.example", &ed)).into_bytes(),
            [b"# caf\xe9\n".as_slice(), revoked.replace(' ', "\t").as_bytes()].concat(),
        ] {
            assert_eq!(Temp::new(content).check("a.example", 22, &ed), KnownHost::Revoked);
        }
        // other marker lines say nothing about a host's own key
        let f = Temp::new(format!("@cert-authority * {}\n", ed.to_openssh().unwrap()));
        assert_eq!(f.check("a.example", 22, &ed), KnownHost::Unknown);
    }

    #[test]
    fn replacing_a_changed_key_removes_the_right_line() {
        let (other, old, new, ec) = (key("ed25519"), key("ed25519"), key("ed25519"), key("ecdsa-p256"));
        let f = Temp::new(format!(
            "# managed by ops\n# second comment\n{}{}{}",
            line("other.example", &other),
            line("Target.example", &old),
            line("target.example", &ec),
        ));
        remember("TARGET.example", 22, &new, &f.0).unwrap();
        let after = f.text();
        assert!(after.starts_with("# managed by ops\n# second comment\n"));
        assert!(after.contains(&line("other.example", &other)), "deleted another host's key:\n{after}");
        assert!(!after.contains(&old.to_openssh().unwrap()), "stale key kept:\n{after}");
        assert!(after.contains(&line("target.example", &ec)), "other key type should stay");
        assert!(after.ends_with(&line("target.example", &new)));
        assert_eq!(f.check("target.example", 22, &new), KnownHost::Trusted);
    }

    #[test]
    fn replacing_a_key_keeps_other_hosts_and_patterns() {
        let (old, new) = (key("ed25519"), key("ed25519"));
        let content = [
            b"# caf\xe9\n".as_slice(),
            line("a.example,target.example,10.0.0.5", &old).as_bytes(),
            line("*.example", &old).trim_end().as_bytes(), // no final line break
        ]
        .concat();
        let f = Temp::new(&content);
        remember("target.example", 22, &new, &f.0).unwrap();
        let after = std::fs::read(&f.0).unwrap();
        let want = [
            b"# caf\xe9\n".as_slice(),
            line("a.example,10.0.0.5", &old).as_bytes(),
            line("*.example", &old).as_bytes(),
            line("target.example", &new).as_bytes(),
        ]
        .concat();
        assert_eq!(String::from_utf8_lossy(&after), String::from_utf8_lossy(&want));
        assert_eq!(after, want, "bytes that are not UTF-8 stay as they were");
        assert_eq!(f.check("a.example", 22, &old), KnownHost::Trusted);
        assert_eq!(f.check("target.example", 22, &new), KnownHost::Trusted);
    }

    #[test]
    fn entries_are_listed_and_exactly_those_removed() {
        let (a, b, c) = (key("ed25519"), key("ecdsa-p256"), key("ed25519"));
        let salted = {
            let m = Hmac::<Sha1>::new_from_slice(b"0123456789abcdefghij").unwrap().chain_update("secret.example");
            let e = base64::engine::general_purpose::STANDARD;
            format!("|1|{}|{}", e.encode(b"0123456789abcdefghij"), e.encode(m.finalize().into_bytes()))
        };
        let parts: Vec<Vec<u8>> = vec![
            b"# caf\xe9\n\n".to_vec(),
            line("web.example,10.0.0.5", &a).into(),
            line(&salted, &b).into(),
            line("web.example,10.0.0.5", &a).trim_end().replace('\n', "").into_bytes(), // again, CRLF
            b"\r\n".to_vec(),
            format!("@revoked * {}\n", c.to_openssh().unwrap()).into(),
            b"odd.example ssh-ed25519 garbage\n".to_vec(),
            line("[last.example]:2222", &c).trim_end().into(), // no final line break
        ];
        let f = Temp::new(parts.concat());
        let servers = [("Web", "WEB.example", 22), ("Hidden", "secret.example", 22), ("Else", "web.example", 2222)];
        let servers = servers.map(|(n, h, p)| (n.to_string(), h.to_string(), p));
        let all = list(&f.0, &servers).unwrap();
        let hosts: Vec<Vec<&str>> = all.iter().map(|e| e.hosts.iter().map(String::as_str).collect()).collect();
        assert_eq!(hosts, [vec!["web.example", "10.0.0.5"], vec![], vec!["*"], vec!["odd.example"], vec!["[last.example]:2222"]]);
        assert!(all[1].hashed && !all[0].hashed);
        assert_eq!(all[0].sessions, ["Web"]);
        assert_eq!(all[1].sessions, ["Hidden"], "a hashed name cannot be told from its session");
        assert_eq!(all[2].marker.as_deref(), Some("@revoked"));
        assert_eq!((all[3].key_type.as_deref(), all[3].fingerprint.as_deref()), (None, None));
        assert_eq!(all[0].fingerprint, Some(a.fingerprint(HashAlg::Sha256).to_string()));

        assert!(remove(&f.0, &["nothing".into()]).unwrap().is_empty());
        assert_eq!(std::fs::read(&f.0).unwrap(), parts.concat(), "nothing to remove, yet the file changed");
        let gone = remove(&f.0, &[all[0].id.clone(), all[4].id.clone()]).unwrap();
        assert_eq!(gone.len(), 3, "the repeated line goes too");
        let left = [&parts[0][..], &parts[2], &parts[5], &parts[6]].concat();
        assert_eq!(std::fs::read(&f.0).unwrap(), left);
        assert_eq!(f.check("web.example", 22, &a), KnownHost::Unknown);
    }

    #[test]
    fn the_first_host_creates_the_file() {
        let dir = std::env::temp_dir().join(format!("hiway-kh-{}", uuid::Uuid::new_v4()));
        let path = dir.join(".ssh").join("known_hosts");
        let k = key("ed25519");
        remember("New.example", 2222, &k, &path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), line("[new.example]:2222", &k));
        remember("b.example", 22, &k, &path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), line("[new.example]:2222", &k) + &line("b.example", &k));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
