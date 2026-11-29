//! Local shells (PowerShell, Command Prompt, …) in a pseudo-console (ConPTY on Windows).
//!
//! A local shell registers in the same `AppState::terms` table as SSH shells, so the
//! existing `term_write` / `term_resize` / `term_close` commands and the `term-exit` event
//! work for it unchanged. Only opening differs.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use serde::Serialize;
use serde_json::json;
use tauri::ipc::{Channel as IpcChannel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::mpsc;

use crate::state::{AppState, Term, TermCmd, es};

/// `conn_id` recorded for local terminals (never matches an SSH connection id).
const LOCAL_CONN: &str = "local";

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalShell {
    /// stable id the UI passes back to `local_term_open`
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(skip)]
    pub args: Vec<String>,
}

fn find_on_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(exe)).find(|p| p.is_file())
}

/// Shells available on this machine, best first. Only these can be started: the UI picks
/// one by id, it never passes a program path.
fn detect_shells() -> Vec<LocalShell> {
    let mut out = Vec::new();
    let mut add = |id: &str, name: &str, path: PathBuf, args: &[&str]| {
        out.push(LocalShell {
            id: id.into(),
            name: name.into(),
            path: path.to_string_lossy().into_owned(),
            args: args.iter().map(|s| s.to_string()).collect(),
        });
    };

    #[cfg(windows)]
    {
        let pf = std::env::var_os("ProgramFiles").map(PathBuf::from).unwrap_or_else(|| "C:\\Program Files".into());
        let pwsh = [pf.join("PowerShell\\7\\pwsh.exe"), pf.join("PowerShell\\7-preview\\pwsh.exe")]
            .into_iter()
            .find(|p| p.is_file())
            .or_else(|| find_on_path("pwsh.exe"));
        if let Some(p) = pwsh {
            add("pwsh", "PowerShell 7", p, &["-NoLogo"]);
        }
        let sysroot = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| "C:\\Windows".into());
        let winps = sysroot.join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        if winps.is_file() {
            add("powershell", "Windows PowerShell", winps, &["-NoLogo"]);
        }
        let cmd = sysroot.join("System32\\cmd.exe");
        if cmd.is_file() {
            add("cmd", "Command Prompt", cmd, &[]);
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(p) = find_on_path("pwsh") {
            add("pwsh", "PowerShell", p, &["-NoLogo"]);
        }
        let login = std::env::var("SHELL").ok().map(PathBuf::from).filter(|p| p.is_file());
        if let Some(p) = login.or_else(|| find_on_path("bash")).or_else(|| Some("/bin/sh".into())) {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "shell".into());
            add("login", &name, p, &["-l"]);
        }
    }
    out
}

#[tauri::command]
pub fn local_shells() -> Vec<LocalShell> {
    detect_shells()
}

#[tauri::command]
pub fn local_term_open(
    app: AppHandle,
    state: State<'_, AppState>,
    shell_id: String,
    cols: u32,
    rows: u32,
    on_data: IpcChannel<InvokeResponseBody>,
) -> Result<String, String> {
    let shell = detect_shells()
        .into_iter()
        .find(|s| s.id == shell_id)
        .ok_or_else(|| format!("shell \"{shell_id}\" is not available on this computer"))?;

    let size = |c: u32, r: u32| PtySize { cols: c.clamp(2, 1000) as u16, rows: r.clamp(2, 1000) as u16, pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(es)?;
    let mut cmd = CommandBuilder::new(&shell.path);
    cmd.args(&shell.args);
    if let Some(home) = dirs::home_dir() {
        cmd.cwd(home);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("could not start {}: {e}", shell.name))?;
    drop(pair.slave);
    let mut killer = child.clone_killer();
    let mut reader = pair.master.try_clone_reader().map_err(es)?;
    let mut writer = pair.master.take_writer().map_err(es)?;
    let master = pair.master;

    let term_id = uuid::Uuid::new_v4().to_string();
    let (tx, mut rx) = mpsc::unbounded_channel::<TermCmd>();
    state.terms.lock().unwrap().insert(term_id.clone(), Term { conn_id: LOCAL_CONN.into(), tx: tx.clone() });

    // writer thread: strictly ordered input / resize / close. Dropping `master` closes the
    // pseudo-console, which ends the reader below.
    std::thread::spawn(move || {
        while let Some(cmd) = rx.blocking_recv() {
            match cmd {
                TermCmd::Data(d) => {
                    if writer.write_all(&d).and_then(|_| writer.flush()).is_err() {
                        break;
                    }
                }
                TermCmd::Resize(c, r) => {
                    let _ = master.resize(size(c, r));
                }
                TermCmd::Close => break,
            }
        }
        let _ = killer.kill();
        drop(writer);
        drop(master);
    });

    // waiter thread: on Windows the output pipe stays open after the shell exits until the
    // pseudo-console is closed, so close it as soon as the process ends.
    let exit_code: Arc<Mutex<Option<u32>>> = Arc::default();
    {
        let exit_code = exit_code.clone();
        let tx = tx.clone();
        std::thread::spawn(move || {
            if let Ok(st) = child.wait() {
                *exit_code.lock().unwrap() = Some(st.exit_code());
            }
            let _ = tx.send(TermCmd::Close);
        });
    }

    // reader thread: shell output -> UI
    let tid = term_id.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 16 * 1024];
        // ConPTY asks for the cursor position (ESC[6n) at startup and blocks the shell until it
        // gets an answer. Answer that first query here: xterm.js's own reply can reach the
        // backend before the UI knows this terminal's id and would be dropped.
        let mut startup_query = true;
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut chunk = buf[..n].to_vec();
                    if startup_query {
                        if let Some(i) = chunk.windows(4).position(|w| w == b"\x1b[6n") {
                            startup_query = false;
                            chunk.drain(i..i + 4);
                            let _ = tx.send(TermCmd::Data(b"\x1b[1;1R".to_vec()));
                        }
                    }
                    if !chunk.is_empty() && on_data.send(InvokeResponseBody::Raw(chunk)).is_err() {
                        break;
                    }
                }
            }
        }
        let state = app.state::<AppState>();
        if let Some(t) = state.terms.lock().unwrap().remove(&tid) {
            let _ = t.tx.send(TermCmd::Close);
        }
        // give the waiter a moment to record the exit code
        for _ in 0..20 {
            if exit_code.lock().unwrap().is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let code = *exit_code.lock().unwrap();
        let _ = app.emit("term-exit", json!({ "termId": tid, "exitStatus": code }));
    });

    Ok(term_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_a_shell() {
        assert!(!detect_shells().is_empty(), "no local shell detected");
    }

    /// Runs a shell through the pseudo-console the same way local_term_open does and checks
    /// that output arrives and the reader ends once the process exits (ConPTY keeps the pipe
    /// open until the master is dropped).
    #[test]
    fn shell_output_and_exit() {
        let shell = detect_shells().into_iter().next().expect("shell");
        let pair = native_pty_system()
            .openpty(PtySize { cols: 80, rows: 24, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mut cmd = CommandBuilder::new(&shell.path);
        if shell.id == "cmd" {
            cmd.args(["/c", "echo hi-way-ok"]);
        } else {
            cmd.args(["-NoLogo", "-NoProfile", "-Command", "Write-Output hi-way-ok; exit 3"]);
        }
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let master = Arc::new(Mutex::new(Some(pair.master)));
        let m2 = master.clone();
        let exited = Arc::new(Mutex::new(None::<u32>));
        let ex2 = exited.clone();
        std::thread::spawn(move || {
            let st = child.wait().unwrap();
            *ex2.lock().unwrap() = Some(st.exit_code());
            m2.lock().unwrap().take(); // close the pseudo-console
        });
        let out = Arc::new(Mutex::new(Vec::new()));
        let out2 = out.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                // answer the cursor-position query like a real terminal (xterm.js does this)
                if buf[..n].windows(4).any(|w| w == b"\x1b[6n") {
                    let _ = writer.write_all(b"\x1b[1;1R").and_then(|_| writer.flush());
                }
                out2.lock().unwrap().extend_from_slice(&buf[..n]);
            }
            let _ = tx.send(());
        });
        let finished = rx.recv_timeout(std::time::Duration::from_secs(30)).is_ok();
        let text = String::from_utf8_lossy(&out.lock().unwrap()).into_owned();
        assert!(finished, "reader did not finish; exited={:?}; output so far: {text:?}", *exited.lock().unwrap());
        assert!(text.contains("hi-way-ok"), "output was: {text:?}");
        let code = exited.lock().unwrap().expect("exit code");
        if shell.id != "cmd" {
            assert_eq!(code, 3);
        }
    }
}
