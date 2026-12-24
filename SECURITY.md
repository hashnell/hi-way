# Security Policy

Hi-Way handles SSH credentials, private keys and host keys, so we take security reports seriously.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report privately through GitHub: go to the repository's **Security** tab → **Report a vulnerability**.
Include what you found, how to reproduce it, the Hi-Way version, and the impact you expect.

We aim to acknowledge reports within a few days and will keep you updated until a fix is released.
Please give us reasonable time to ship a fix before disclosing publicly.

## Supported versions

Only the latest release receives security fixes while Hi-Way is pre-1.0.

## Security model (summary)

- Everything Hi-Way saves — sessions and their passwords / key passphrases, folders, SFTP bookmarks,
  snippets and quick-connect history — is kept in one encrypted file, `%APPDATA%\Hi-Way\vault.dat`
  (XChaCha20-Poly1305 under a random 256-bit data key). The data key is wrapped with Windows DPAPI (bound to
  the Windows user account) and, when a master password is set, additionally with a key derived from it
  (Argon2id, 64 MiB, 3 passes). Setting, changing or removing the master password also makes a new data key,
  so an older copy of the file never opens the current vault. A forgotten master password cannot be recovered; the vault can only be set
  aside and started over. While unlocked, the decrypted data is held in the backend process's memory only;
  saved passwords are never sent to the UI layer. A saved password is tied to the session's host, port and
  user: retargeting the session without re-entering it discards it. The vault is written crash-safely, and a
  Hi-Way window refuses to save over changes another window made (which could otherwise silently undo, for
  example, a newly set master password).
- With a master password, Hi-Way can be locked by hand or after a set time without use. Locking closes the vault:
  the data key, saved passwords, snippets and other lists are wiped from the backend's memory, as they are when
  Hi-Way exits. Open connections, shells, port forwards and transfers keep running behind the lock screen. Starting
  over with an empty vault from there closes them, so it is no way around the lock. Wiping covers Hi-Way's own
  copies; Windows, the UI's web view and libraries may still hold remains of a password that was typed or used.
- A remote file opened in Notepad is a plain copy in `%TEMP%\hi-way-edit` while it is being edited. The copy is
  deleted when its SFTP pane closes or Hi-Way exits, and at the next start after a crash. A copy whose last changes
  may not have been uploaded is kept, and Hi-Way asks what to do with it.
- DPAPI alone protects against other Windows accounts and a copied or stolen file; it does not protect
  against malware running as the same Windows user. A master password raises that bar for data at rest.
- Server host keys are verified against `~/.ssh/known_hosts` (shared with OpenSSH); unknown or changed keys
  require explicit confirmation, and changed keys are flagged prominently. The file is read by OpenSSH's rules
  (any letter case, patterns, hashed names); one that cannot be read stops the connection. A key of a *different type* than
  the one on record also counts as changed, key types already on record are negotiated first, and
  `@revoked` entries are refused. The accept buttons only respond after a short pause in typing, so a stray
  Enter or click cannot trust a key by accident.
- The server is untrusted input: SFTP file names are sanitized so a download can never write outside the
  chosen folder or disguise its type (bidirectional-override characters are neutralized), recursive
  downloads are bounded and cancellable, terminal links open only as http(s) in the system browser, and
  server-initiated channels Hi-Way did not request (agent, X11, …) are refused.
- Pasted text is stripped of control characters (so clipboard content cannot break out of the shell's
  bracketed-paste mode and run commands), and pasting several lines into a shell that would run them at once
  asks for confirmation first, showing what would run.
- Port forwards listen on loopback unless configured otherwise; the UI warns when a forward would be
  reachable from other computers.
- Generated private keys are created readable only by the current user (and SYSTEM), as ssh-keygen does.
- Release builds run the UI under a strict Content-Security-Policy and load no remote content.
- `src-tauri/examples/dev_server.rs` is a **development-only** SSH server with a fixed password. It is not part
  of the app or installer; never expose it on a network.
