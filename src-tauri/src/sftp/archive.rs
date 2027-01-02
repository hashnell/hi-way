//! Compressing and extracting on the server, with the server's own tools (tar, zip, gzip…).
//!
//! Nothing is ever replaced. Both work under a temporary name in the folder itself, and only the
//! finished result gets its real name, which a file or folder that is there keeps. So whatever goes
//! wrong half-way, or is cancelled, leaves no half archive and no mix of old and new files.

use super::*;

// ───────────────────────── the scripts ─────────────────────────
// Like the checksum scripts (`HashAlg::server_script`): constant text, and everything that varies
// comes in over stdin, one line each, so that no file name can become a command. Free of `'`, `!`,
// `\` and line breaks, which keeps them literal inside single quotes in every login shell.

/// exit status: the server's shell cannot open the folder
const NO_FOLDER: u32 = 125;
/// exit status: the tool is not there
const NO_TOOL: u32 = 127;
/// exit status: done, but a file changed while it was read
const CHANGED: u32 = 3;

/// stdin: kind, folder, archive to make (full path), then the names to put in it.
/// Links are stored as links, by zip too: followed, one could lead out of the folder or in circles.
const COMPRESS: &str = concat!(
    "IFS= read -r k || exit 126; IFS= read -r d || exit 126; IFS= read -r o || exit 126; ",
    "LC_ALL=C.UTF-8; export LC_ALL; cd -- \"$d\" || exit 125; set --; ",
    // a name that looks like an option (-x), or like tar's or zip's @list
    "while IFS= read -r n; do case \"$n\" in -*|@*) n=\"./$n\";; esac; set -- \"$@\" \"$n\"; done; ",
    "[ $# -gt 0 ] || exit 126; ",
    "if [ \"$k\" = zip ]; then ",
    "command -v zip >/dev/null 2>&1 || exit 127; exec zip -q -r -y \"$o\" \"$@\"; fi; ",
    "command -v tar >/dev/null 2>&1 || exit 127; tar -czf \"$o\" \"$@\"; s=$?; ",
    // GNU tar says 1 when a file (a log, say) changed meanwhile; other tars say 1 for any error
    "if [ $s -eq 1 ] && tar --version 2>/dev/null | grep -q GNU; then exit 3; fi; exit $s"
);

/// stdin: kind, archive (full path), empty folder to extract into, file name for a single file.
const EXTRACT: &str = concat!(
    "IFS= read -r k || exit 126; IFS= read -r a || exit 126; IFS= read -r t || exit 126; IFS= read -r o || exit 126; ",
    "LC_ALL=C.UTF-8; export LC_ALL; cd -- \"$t\" || exit 125; ",
    "case \"$k\" in ",
    "tar) exec tar -xf \"$a\";; tgz) exec tar -xzf \"$a\";; tbz) exec tar -xjf \"$a\";; txz) exec tar -xJf \"$a\";; ",
    "gz) exec gzip -dc < \"$a\" > \"./$o\";; bz2) exec bzip2 -dc < \"$a\" > \"./$o\";; xz) exec xz -dc < \"$a\" > \"./$o\";; ",
    "zip) ",
    // unzip says 1 when all went well but for a warning
    "if command -v unzip >/dev/null 2>&1; then unzip -qq -o \"$a\"; s=$?; if [ $s -eq 1 ]; then exit 0; fi; exit $s; fi; ",
    "if command -v bsdtar >/dev/null 2>&1; then exec bsdtar -xf \"$a\"; fi; ",
    "if command -v python3 >/dev/null 2>&1; then exec python3 -m zipfile -e \"$a\" .; fi; ",
    "exit 127;; esac; exit 126"
);

/// File name endings, longest first, with the `k` of EXTRACT. Keep in sync with `archiveStem` in
/// src/sftp/paths.ts.
const KINDS: &[(&str, &str)] = &[
    (".tar.gz", "tgz"),
    (".tar.bz2", "tbz"),
    (".tar.xz", "txz"),
    (".tar.zst", "tar"),
    (".tgz", "tgz"),
    (".tbz2", "tbz"),
    (".tbz", "tbz"),
    (".txz", "txz"),
    (".tzst", "tar"),
    (".tar", "tar"),
    (".zip", "zip"),
    (".gz", "gz"),
    (".bz2", "bz2"),
    (".xz", "xz"),
];

/// How to extract a file, going by its name, and that name without the ending.
fn kind_of(name: &str) -> Option<(&'static str, &str)> {
    KINDS.iter().find_map(|(end, kind)| {
        let at = name.len().checked_sub(end.len()).filter(|at| *at > 0 && name.is_char_boundary(*at))?;
        name[at..].eq_ignore_ascii_case(end).then(|| (*kind, &name[..at]))
    })
}

/// A script on the server came to its end.
struct Ran {
    status: Option<u32>,
    /// the end of what it printed
    said: String,
}

/// The last lines of a program's output, without control characters, short enough for a message.
fn last_words(out: &[u8]) -> String {
    let text: String = String::from_utf8_lossy(out)
        .chars()
        .map(|c| if c == '\n' { c } else if c.is_control() || is_bidi_control(c) { ' ' } else { c })
        .collect();
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let end = lines[lines.len().saturating_sub(3)..].join("\n");
    end.chars().skip(end.chars().count().saturating_sub(400)).collect()
}

/// Runs a constant script with `lines` as its input.
async fn run_on_server(conn: &Conn, script: &str, lines: &[&str], guard: &TransferGuard<'_>) -> Result<Ran, String> {
    const NO_SHELL: &str = "This server runs no commands for this user (file transfer only), so nothing can be compressed or extracted there";
    let mut ch = conn.handle.channel_open_session().await.map_err(|_| NO_SHELL)?;
    let input = lines.join("\n") + "\n";
    if ch.exec(true, format!("sh -c '{script}'")).await.is_err()
        || ch.data(input.as_bytes()).await.is_err()
        || ch.eof().await.is_err()
    {
        let _ = ch.close().await;
        return Err(NO_SHELL.into());
    }
    let (mut out, mut status) = (Vec::new(), None);
    loop {
        tokio::select! {
            msg = ch.wait() => match msg {
                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                    out.extend_from_slice(&data);
                    let extra = out.len().saturating_sub(4096);
                    out.drain(..extra);
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => status = Some(exit_status),
                Some(ChannelMsg::Failure) => {
                    let _ = ch.close().await;
                    return Err(NO_SHELL.into());
                }
                Some(ChannelMsg::Close) | None => break,
                Some(_) => {}
            },
            _ = until_cancelled(guard) => {
                // newer servers pass the signal on; on others the tool fails once its folder is gone
                let _ = ch.signal(russh::Sig::TERM).await;
                let _ = ch.close().await;
                return Err(CANCELLED.into());
            }
        }
    }
    let _ = ch.close().await;
    Ok(Ran { status, said: last_words(&out) })
}

/// Err unless the script did its work. `tool`: what to say when that is missing.
fn worked(ran: &Ran, tool: &str) -> Result<(), String> {
    match ran.status {
        Some(0 | CHANGED) => Ok(()),
        Some(NO_TOOL) => Err(tool.into()),
        Some(NO_FOLDER) => Err("The server's shell cannot open this folder (it may see other folders than SFTP does)".into()),
        _ if !ran.said.is_empty() => Err(ran.said.clone()),
        Some(s) => Err(format!("The server's tool failed (exit status {s})")),
        None => Err("It was cut off on the server before it was done".into()),
    }
}

// ───────────────────────── results ─────────────────────────

/// `name`, or `name (2)`, `name (3)`… if that is taken.
fn free_name(name: &str, taken: &HashSet<String>) -> String {
    if !taken.contains(name) {
        return name.into();
    }
    (2..).map(|n| format!("{name} ({n})")).find(|n| !taken.contains(n)).expect("endless")
}

async fn names_in(s: &SftpSession, dir: &str) -> Result<Vec<(String, bool)>, String> {
    let entries = s.read_dir(dir.to_string()).await.map_err(|e| format!("{dir}: {e}"))?;
    Ok(entries.map(|e| (e.file_name(), mode_is_dir(e.metadata().permissions))).collect())
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Extracted {
    /// the folder made for it, or the one thing that was in it
    path: String,
    /// so many things in the archive had a name that is taken: all went into a folder of their own
    clashes: usize,
}

/// Takes what was extracted from the temporary folder `t` to where it belongs. `here`: right into
/// `dir`, if nothing there has one of the names. Otherwise into a new folder named after the
/// archive (`stem`).
async fn settle(s: &SftpSession, dir: &str, t: &str, stem: &str, here: bool) -> Result<Extracted, String> {
    let new = names_in(s, t).await?;
    if new.is_empty() {
        return Err("The archive is empty".into());
    }
    let taken: HashSet<String> = names_in(s, dir).await?.into_iter().map(|(n, _)| n).collect();
    let clashes = if here { new.iter().filter(|(n, _)| taken.contains(n)).count() } else { 0 };
    let move_out = async |from: String, to: &str| s.rename(from, to.to_string()).await.map_err(|e| format!("{to}: {e}"));

    if here && clashes == 0 {
        for (name, _) in &new {
            move_out(join_posix(t, name), &join_posix(dir, name)).await?;
        }
        let _ = s.remove_dir(t.to_string()).await;
        let path = if let [(one, _)] = new.as_slice() { join_posix(dir, one) } else { dir.to_string() };
        return Ok(Extracted { path, clashes });
    }
    let path = join_posix(dir, &free_name(stem, &taken));
    match new.as_slice() {
        // site.zip holding one folder `site`: that folder itself, not site/site
        [(one, true)] if one == stem => {
            move_out(join_posix(t, one), &path).await?;
            let _ = s.remove_dir(t.to_string()).await;
        }
        _ => move_out(t.to_string(), &path).await?,
    }
    Ok(Extracted { path, clashes })
}

/// A name of one file, fit to be a line of a script's input.
fn plain_name(n: &str) -> bool {
    !matches!(n, "" | "." | "..") && !n.contains(['/', '\n', '\0'])
}

/// Extracts `path` with `run`, which gets the script and its input.
async fn extract<F>(s: &SftpSession, path: &str, here: bool, run: impl FnOnce(&'static str, Vec<String>) -> F) -> Result<Extracted, String>
where
    F: Future<Output = Result<Ran, String>>,
{
    let name = posix_basename(path);
    let dir = posix_sibling(path, "");
    let dir = if dir.len() > 1 { dir.trim_end_matches('/').to_string() } else { dir };
    let (kind, stem) = kind_of(name).ok_or("Hi-Way does not know this kind of archive")?;
    if path.contains(['\n', '\0']) {
        return Err("The name has a line break in it: rename it first".into());
    }
    if kind == "zip" && name.contains(['*', '?', '[', '\\']) {
        // unzip would take it for a pattern, and might open another archive
        return Err("unzip cannot open an archive with * ? [ or \\ in its name: rename it first".into());
    }
    let t = join_posix(&dir, &part_name());
    s.create_dir(t.clone()).await.map_err(|e| format!("Nothing can be created in this folder: {e}"))?;
    let res = async {
        let ran = run(EXTRACT, vec![kind.into(), path.into(), t.clone(), stem.into()]).await?;
        let tool = match kind {
            "zip" => "unzip is not installed on the server",
            "gz" => "gzip is not installed on the server",
            "bz2" => "bzip2 is not installed on the server",
            "xz" => "xz is not installed on the server",
            _ => "tar is not installed on the server",
        };
        worked(&ran, tool)?;
        settle(s, &dir, &t, stem, here).await
    }
    .await;
    if res.is_err() {
        clear_away(s, &t).await;
    }
    res
}

/// Removes an unfinished extraction. A tool that is being stopped may still be writing there.
async fn clear_away(s: &SftpSession, t: &str) {
    for _ in 0..5 {
        if remove_tree(s, t.to_string()).await.is_ok() || s.symlink_metadata(t.to_string()).await.is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Compressed {
    path: String,
    /// a file changed while it was being read, so the archive may hold part of its old contents
    changed: bool,
}

/// Packs `names` from `dir` into the new archive `name` with `run`.
async fn compress<F>(
    s: &SftpSession,
    dir: &str,
    names: &[String],
    name: &str,
    run: impl FnOnce(&'static str, Vec<String>) -> F,
) -> Result<Compressed, String>
where
    F: Future<Output = Result<Ran, String>>,
{
    let (kind, end) = match kind_of(name) {
        Some(("tgz", _)) => ("tgz", ".tar.gz"),
        Some(("zip", _)) => ("zip", ".zip"),
        _ => return Err("The name of the archive must end in .tar.gz or .zip".into()),
    };
    if !plain_name(name) || dir.contains(['\n', '\0']) {
        return Err(format!("{name:?} is not a usable name"));
    }
    if let Some(bad) = names.iter().find(|n| !plain_name(n)) {
        return Err(format!("{bad:?} cannot be packed: rename it first"));
    }
    let path = join_posix(dir, name);
    if s.symlink_metadata(path.clone()).await.is_ok() {
        return Err(format!("{name} already exists"));
    }
    // with the real ending: zip adds one to a name that has none
    let t = join_posix(dir, &format!("{}{end}", part_name()));
    let mut lines = vec![kind.to_string(), dir.to_string(), t.clone()];
    lines.extend(names.iter().cloned());
    let res = async {
        let ran = run(COMPRESS, lines).await?;
        let tool = if kind == "zip" { "zip is not installed on the server. Choose .tar.gz instead" } else { "tar is not installed on the server" };
        worked(&ran, tool)?;
        s.rename(t.clone(), path.clone()).await.map_err(|e| format!("{name}: {e}"))?;
        Ok(Compressed { path: path.clone(), changed: ran.status == Some(CHANGED) })
    }
    .await;
    if res.is_err() {
        let _ = s.remove_file(t).await;
    }
    res
}

// ───────────────────────── commands ─────────────────────────

/// Packs `names` (in the folder `dir`) into a new archive there, .tar.gz or .zip by its name.
/// `op_id` cancels (transfer_cancel).
#[tauri::command]
pub async fn sftp_compress(
    app: State<'_, AppState>,
    st: State<'_, SftpState>,
    sftp_id: String,
    dir: String,
    names: Vec<String>,
    name: String,
    op_id: String,
) -> Result<Compressed, String> {
    let c = st.conn(&sftp_id)?;
    let conn = app.conn(&c.conn_id)?;
    let guard = TransferGuard::new(&st, &op_id);
    let run = async |script: &'static str, lines: Vec<String>| {
        run_on_server(&conn, script, &lines.iter().map(String::as_str).collect::<Vec<_>>(), &guard).await
    };
    compress(&c.session, &dir, &names, &name, run).await
}

/// Extracts an archive next to itself: `here` = right into its folder (unless something there has
/// one of the names), else into a new folder named after it. `op_id` cancels (transfer_cancel).
#[tauri::command]
pub async fn sftp_extract(
    app: State<'_, AppState>,
    st: State<'_, SftpState>,
    sftp_id: String,
    path: String,
    here: bool,
    op_id: String,
) -> Result<Extracted, String> {
    let c = st.conn(&sftp_id)?;
    let conn = app.conn(&c.conn_id)?;
    let guard = TransferGuard::new(&st, &op_id);
    let run = async |script: &'static str, lines: Vec<String>| {
        run_on_server(&conn, script, &lines.iter().map(String::as_str).collect::<Vec<_>>(), &guard).await
    };
    extract(&c.session, &path, here, run).await
}

#[cfg(test)]
pub(super) mod for_tests {
    //! What `transfer_tests` needs to try this against its server in memory and a real one.
    use super::*;

    pub type Answer = Result<(Option<u32>, String), String>;

    pub async fn extract_with<F: Future<Output = Answer>>(
        s: &SftpSession,
        path: &str,
        here: bool,
        run: impl FnOnce(&'static str, Vec<String>) -> F,
    ) -> Result<(String, usize), String> {
        let r = extract(s, path, here, async |sc, l| run(sc, l).await.map(|(status, said)| Ran { status, said })).await?;
        Ok((r.path, r.clashes))
    }

    pub async fn compress_with<F: Future<Output = Answer>>(
        s: &SftpSession,
        dir: &str,
        names: &[&str],
        name: &str,
        run: impl FnOnce(&'static str, Vec<String>) -> F,
    ) -> Result<(String, bool), String> {
        let names: Vec<String> = names.iter().map(|n| n.to_string()).collect();
        let r = compress(s, dir, &names, name, async |sc, l| run(sc, l).await.map(|(status, said)| Ran { status, said })).await?;
        Ok((r.path, r.changed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scripts_stay_literal_in_every_shell() {
        for s in [COMPRESS, EXTRACT] {
            assert!(!s.contains(['\'', '!', '\\', '\n']), "{s}");
        }
    }

    #[test]
    fn archives_are_known_by_their_names() {
        for (name, want) in [
            ("site.tar.gz", Some(("tgz", "site"))),
            ("Site.TGZ", Some(("tgz", "Site"))),
            ("a.b.tar.zst", Some(("tar", "a.b"))),
            ("access.log.2.gz", Some(("gz", "access.log.2"))),
            ("größe.zip", Some(("zip", "größe"))),
            (".zip", None),
            (".tar.gz", Some(("gz", ".tar"))),
            ("zip", None),
            ("é", None),
            ("notes.txt", None),
        ] {
            assert_eq!(kind_of(name), want, "{name}");
        }
    }

    #[test]
    fn a_taken_name_gets_a_number() {
        let taken: HashSet<String> = ["a", "a (2)"].map(String::from).into();
        assert_eq!(free_name("b", &taken), "b");
        assert_eq!(free_name("a", &taken), "a (3)");
    }

    #[test]
    fn messages_are_short_and_harmless() {
        let out = b"one\ntwo\n\x1b[31mtar: x: Cannot open\x07\r\n\n tar: Exiting\xff now \n";
        assert_eq!(last_words(out), "two\n[31mtar: x: Cannot open\ntar: Exiting\u{fffd} now");
        assert!(last_words(&[b'x'; 4096]).len() <= 400);
        assert_eq!(last_words(b""), "");
    }
}
