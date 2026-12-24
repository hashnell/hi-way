# Hi-Way

A fast, keyboard-friendly SSH / SFTP client for Windows, built with **Tauri v2** (Rust) + **React** + **xterm.js**.

![Hi-Way: split SSH terminals and SFTP browser](docs/screenshots/main.png)

## Download

Grab the latest `Hi-Way_*_x64-setup.exe` from the [Releases page](../../releases/latest) and run it
(installs for the current user, no admin rights needed; requires Windows 10/11 with WebView2, which Windows 11 includes).

> The installer is not code-signed yet, so Windows SmartScreen may warn on first run —
> choose **More info → Run anyway**.

## Features

- **Tabbed SSH terminals** with **tmux-style split panes** (prefix `Ctrl+B`): `%` / `"` split, arrows move focus, `z` zoom, `x` close, `c` new tab, `n`/`p` switch tabs, `s` broadcast input to every pane in a tab, `f` open SFTP
- **Session manager**: folders, search, colour tags, jump hosts (ProxyJump), startup command, per-session terminal theme/font
- **Authentication**: password, keyboard-interactive, private keys (**Ed25519**, ECDSA, RSA; OpenSSH, PEM and PuTTY `.ppk`, passphrase-protected), SSH agent (Windows OpenSSH agent / Pageant)
- **Encrypted vault**: sessions, saved passwords, SFTP bookmarks, snippets and quick-connect history live in one encrypted file, unlocked by your Windows account (DPAPI) and optionally a **master password** (Argon2id); saved passwords are never sent to the UI. With a master password Hi-Way can be **locked** (Ctrl+Shift+L, or by itself after a number of minutes set in Settings) while connections and transfers keep running
- **Host-key verification** against `~/.ssh/known_hosts` (shared with OpenSSH), with SHA256 fingerprints and loud warnings on changed keys
- **SFTP**: dual-pane local/remote browser, drag-and-drop (also from Explorer), recursive upload/download with progress, cancel, rename, delete, chmod, new folder; local deletes go to the Recycle Bin
- **Port forwarding**: local (`-L`), remote (`-R`), dynamic SOCKS4/5 (`-D`), auto-start per session
- **Key manager**: generate Ed25519 (default) / ECDSA / RSA-4096 keys, copy public key, install into a server's `authorized_keys`

## Development

Requirements: Node + **pnpm**, Rust stable (CI builds with the MSVC toolchain; the GNU/MinGW toolchain is supported too), WebView2 (preinstalled on Windows 11).

```sh
pnpm install
pnpm tauri dev        # run the app
pnpm build            # type-check + build the frontend only
cd src-tauri && cargo test --lib
```

Release build / installer (NSIS, per-user install, ~3 MB):

```sh
pnpm tauri build
# -> src-tauri/target/release/bundle/nsis/Hi-Way_<version>_x64-setup.exe
```

Release builds run with a strict Content-Security-Policy (no remote content); dev builds don't, so Vite HMR works.

### Local test server

No SSH server handy? Run the bundled development server (never ship it):

```sh
cd src-tauri
cargo run --example dev_server -- 2222
```

Then connect Hi-Way to `127.0.0.1:2222`, any user, password `hiway` — or any key (restrict with
`src-tauri/target/dev_server_authorized_keys`). User `kbd` forces keyboard-interactive auth.
It provides a small test shell (`help`), SFTP over a sandbox folder, and direct/remote TCP forwarding.

## Layout

```
src/                 React UI (api.ts = the frontend↔backend contract)
src-tauri/src/
  ssh.rs             connections, auth, host keys, jump hosts, PTY terminals
  known_hosts.rs     ~/.ssh/known_hosts: looking host keys up, recording accepted ones
  edits.rs           temp copies of remote files opened in Notepad, and their clean-up
  vault.rs           encrypted vault (%APPDATA%\Hi-Way\vault.dat): DPAPI + optional master password
  store.rs           saved sessions + folders (kept in the vault)
  keys.rs            key generation / inspection / install
  sftp.rs            SFTP + local filesystem
  forward.rs         -L / -R / -D forwarding
  state.rs           shared state
src-tauri/examples/dev_server.rs   local SSH server for testing
```

## Notes

- Built on the GNU toolchain the lib is compiled as `rlib` only (a `cdylib` exceeds MinGW's 65535 export-ordinal limit).
- The Windows app manifest is embedded by `build.rs` (not tauri-build) so test binaries get it too.
- On the GNU toolchain the exe needs `WebView2Loader.dll` next to it; the NSIS installer includes it.
- A running Hi-Way locks `target/debug/hi-way.exe` — close it before `cargo build`.

## Contributing & security

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or <http://www.apache.org/licenses/LICENSE-2.0>)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or <http://opensource.org/licenses/MIT>)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in the work by you,
as defined in the Apache-2.0 license, shall be dual licensed as above, without any additional terms or conditions.
