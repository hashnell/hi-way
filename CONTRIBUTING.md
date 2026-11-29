# Contributing to Hi-Way

Thanks for your interest! Bug reports, ideas and pull requests are welcome.

## Getting started

Requirements: Windows 10/11, Node.js (LTS) with **pnpm**, Rust stable (MSVC or GNU toolchain).

```sh
pnpm install
pnpm tauri dev          # run the app with hot reload
```

Use **pnpm** for everything (`pnpm add`, `pnpm dlx`, …) — please don't commit `package-lock.json` or `yarn.lock`.

### Test without a real server

```sh
cd src-tauri
cargo run --example dev_server -- 2222
```

Connect to `127.0.0.1:2222`, any user, password `hiway` (or any key). It offers a small test shell, SFTP over a
sandbox folder and TCP forwarding — enough to exercise most of the app.

## Before opening a pull request

```sh
pnpm build                       # TypeScript type-check + frontend build
cd src-tauri
cargo test --lib                 # Rust unit tests
cargo clippy --all-targets       # lints (please don't add new warnings)
cargo fmt                        # formatting
```

- Keep pull requests focused; describe *what* and *why*.
- The frontend ↔ backend contract lives in `src/api.ts`. If you add or change a Tauri command, update it there
  and in `src-tauri/src/lib.rs`.
- Never commit secrets, real hostnames/IPs, private keys or your own `sessions.json`.
- UI: use the in-app modals/toasts — not `window.alert/confirm/prompt`.

## Project layout

See the **Layout** section of the [README](README.md).

## License

By contributing, you agree that your contributions are dual-licensed under the MIT and Apache-2.0 licenses,
as described in the README, without any additional terms or conditions.
