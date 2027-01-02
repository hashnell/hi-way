//! The program files are opened with for editing: Notepad, or the one chosen in Settings.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Editors looked for, by the name of their program file.
#[cfg(windows)]
const KNOWN: &[&str] = &["Code.exe", "VSCodium.exe", "Cursor.exe", "notepad++.exe", "sublime_text.exe", "Zed.exe"];

/// Where their installers put them, under `%LOCALAPPDATA%\Programs` and the two Program Files.
#[cfg(windows)]
const FOLDERS: &[&str] = &["Microsoft VS Code", "VSCodium", "cursor", "Notepad++", "Sublime Text", "Sublime Text 3", "Zed"];

/// The known editors found in `dirs`, each once, in the order of `KNOWN`.
#[cfg(windows)]
fn find_in(dirs: &[PathBuf]) -> Vec<PathBuf> {
    KNOWN.iter().filter_map(|exe| dirs.iter().map(|d| d.join(exe)).find(|p| p.is_file())).collect()
}

/// Full paths of the editors installed on this PC, besides Notepad.
#[tauri::command]
pub async fn editors_list() -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        let var = |v: &str| std::env::var_os(v).map(PathBuf::from);
        let roots = [var("LOCALAPPDATA").map(|d| d.join("Programs")), var("ProgramFiles"), var("ProgramFiles(x86)")];
        let mut dirs: Vec<PathBuf> = roots.iter().flatten().flat_map(|r| FOLDERS.iter().map(move |f| r.join(f))).collect();
        // Scoop and the like: VS Code puts `<its folder>\bin` in PATH, others their folder itself
        for d in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).filter(|d| d.is_absolute()) {
            if d.file_name().is_some_and(|n| n.eq_ignore_ascii_case("bin")) {
                dirs.extend(d.parent().map(Path::to_path_buf));
            }
            dirs.push(d);
        }
        Ok(find_in(&dirs).iter().map(|p| p.to_string_lossy().into_owned()).collect())
    }
    #[cfg(not(windows))]
    Ok(vec![])
}

/// A chosen editor must be a program itself. A `.cmd` / `.bat` would run in cmd.exe, which reads
/// `%` and `&` in a file name (one a server may have chosen) as its own syntax.
fn check_editor(editor: &str) -> Result<&Path, String> {
    let p = Path::new(editor);
    if cfg!(windows) && !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
        return Err(format!("{editor} is not a program (.exe). Choose another editor in Settings"));
    }
    if !p.is_absolute() || !p.is_file() {
        return Err(format!("{editor} was not found. Choose another editor in Settings"));
    }
    Ok(p)
}

/// Opens a local file in `editor` (None: the system's own text editor, Notepad on Windows).
#[tauri::command]
pub async fn open_in_editor(path: String, editor: Option<String>) -> Result<(), String> {
    if !Path::new(&path).is_file() {
        return Err(format!("{path}: not a file"));
    }
    let mut cmd = match editor.as_deref().filter(|e| !e.trim().is_empty()) {
        Some(e) => Command::new(check_editor(e)?),
        None => system_editor(),
    };
    cmd.arg(&path).spawn().map(|_| ()).map_err(|e| format!("could not start the editor: {e}"))
}

#[cfg(windows)]
fn system_editor() -> Command {
    let sysroot = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| "C:\\Windows".into());
    Command::new(sysroot.join("System32\\notepad.exe"))
}

#[cfg(target_os = "macos")]
fn system_editor() -> Command {
    let mut c = Command::new("open");
    c.arg("-t");
    c
}

#[cfg(all(unix, not(target_os = "macos")))]
fn system_editor() -> Command {
    Command::new("xdg-open")
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn known_editors_are_found_once() {
        let root = std::env::temp_dir().join(format!("hiway-ed-{}", uuid::Uuid::new_v4()));
        let (a, b) = (root.join("a"), root.join("b"));
        for (dir, exe) in [(&a, "notepad++.exe"), (&b, "notepad++.exe"), (&b, "Code.exe"), (&b, "other.exe")] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join(exe), b"").unwrap();
        }
        assert_eq!(find_in(&[a.clone(), b.clone()]), [b.join("Code.exe"), a.join("notepad++.exe")]);
        assert!(check_editor(&a.join("notepad++.exe").to_string_lossy()).is_ok());
        assert!(check_editor(&a.join("gone.exe").to_string_lossy()).is_err());
        std::fs::write(a.join("code.cmd"), b"").unwrap();
        assert!(check_editor(&a.join("code.cmd").to_string_lossy()).is_err(), "a script was taken for a program");
        assert!(check_editor("notepad++.exe").is_err(), "a name alone would be looked up in the current folder");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
