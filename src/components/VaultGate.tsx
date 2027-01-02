// Startup screen shown until the vault is open: first-run setup, master-password unlock,
// and recovery when the vault cannot be opened. Also the lock screen over a running Hi-Way.

import { type FormEvent, useEffect, useRef, useState } from "react";
import { sshDisconnect, vaultCreate, vaultReset, vaultUnlock } from "../api";
import { confirmDialog } from "../dialogs/Modal";
import { cls, errMsg } from "../lib/util";
import { getApp } from "../state/app";
import { getVault, useVault } from "../state/vault";
import { Logo } from "./Icon";

export const MIN_PASSWORD = 8;

/** Validates a new master password + its confirmation; null = fine. */
export function newPasswordError(pw: string, confirm: string): string | null {
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters`;
  if (pw !== confirm) return "The two passwords do not match";
  return null;
}

export function VaultGate() {
  const st = useVault((s) => s.state);
  const error = useVault((s) => s.error);
  const opened = useVault((s) => s.opened);
  return (
    <div className={cls("vault-gate", opened && "vault-gate--over")}>
      <div className="vault-card">
        <div className="vault-card__brand">
          <Logo size={40} />
          <span className="brand__name">
            Hi<span className="brand__dash">-</span>Way
          </span>
        </div>
        {st === "loading" && <p className="muted center">Opening your vault…</p>}
        {st === "new" && <Setup />}
        {st === "locked" && <Unlock />}
        {st === "error" && <Broken message={error ?? "Unknown error"} />}
      </div>
    </div>
  );
}

function Setup() {
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async (password: string | null) => {
    setBusy(true);
    setErr(null);
    try {
      getVault().set(await vaultCreate(password));
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const bad = newPasswordError(pw, confirm);
    if (bad) return setErr(bad);
    void create(pw);
  };

  return (
    <form onSubmit={submit}>
      <h2 className="vault-card__title">Protect what Hi-Way saves</h2>
      <p className="vault-card__text">
        Sessions, saved passwords, bookmarks, snippets, notes and history are stored in one encrypted vault on this PC. Choose a master
        password to unlock it each time Hi-Way starts.
      </p>
      <label className="field">
        <span className="field__label">Master password</span>
        <input className="input" type="password" value={pw} onChange={(e) => (setPw(e.target.value), setErr(null))} autoFocus disabled={busy} />
      </label>
      <label className="field">
        <span className="field__label">Repeat it</span>
        <input className="input" type="password" value={confirm} onChange={(e) => (setConfirm(e.target.value), setErr(null))} disabled={busy} />
      </label>
      <div className="hint">There is no way to recover a forgotten master password — the vault can only be started over, empty.</div>
      {err && <div className="form-error">{err}</div>}
      <button className="btn btn--primary vault-card__main" type="submit" disabled={busy}>
        {busy ? "Creating…" : "Create vault"}
      </button>
      <button type="button" className="btn btn--ghost vault-card__alt" disabled={busy} onClick={() => void create(null)}>
        Skip — protect it with my Windows account only
      </button>
      <div className="hint center">You can set, change or remove the master password later in Settings.</div>
    </form>
  );
}

async function startOver(reason: string): Promise<void> {
  const ok = await confirmDialog({
    title: "Start with an empty vault?",
    message: (
      <>
        {reason} Hi-Way will set the current vault file aside (it is renamed, not deleted) and start over with no saved sessions,
        bookmarks, snippets or notes.{getVault().opened && " Everything that is open now is closed: connections, shells and transfers."}
      </>
    ),
    confirmLabel: "Start over",
    danger: true,
    overLock: true,
  });
  if (!ok) return;
  const status = await vaultReset();
  if (!getVault().opened) return getVault().set(status);
  // Locked while in use: a new vault must not be a way past the lock to what is open behind it.
  // The reload drops all of that whatever becomes of the disconnects.
  const open = Object.values(getApp().connections).filter((c) => !c.local && c.status !== "closed");
  await Promise.race([Promise.allSettled(open.map((c) => sshDisconnect(c.connId))), new Promise((r) => setTimeout(r, 3000))]);
  location.reload();
}

function Unlock() {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const opened = useVault((s) => s.opened);
  const input = useRef<HTMLInputElement>(null);

  // Disabling the field while unlocking drops its focus: give it back after a wrong password.
  useEffect(() => {
    if (!busy) input.current?.focus();
  }, [busy]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pw) return;
    setBusy(true);
    setErr(null);
    try {
      getVault().set(await vaultUnlock(pw));
    } catch (e) {
      setErr(errMsg(e));
      setPw("");
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2 className="vault-card__title">{opened ? "Hi-Way is locked" : "Unlock Hi-Way"}</h2>
      {opened && <p className="vault-card__text center">Connections, shells and transfers keep running.</p>}
      <label className="field">
        <span className="field__label">Master password</span>
        <input
          ref={input}
          className="input"
          type="password"
          value={pw}
          onChange={(e) => (setPw(e.target.value), setErr(null))}
          autoFocus
          disabled={busy}
        />
      </label>
      {err && <div className="form-error">{err}</div>}
      <button className="btn btn--primary vault-card__main" type="submit" disabled={busy || !pw}>
        {busy ? "Unlocking…" : "Unlock"}
      </button>
      <button
        type="button"
        className="btn btn--ghost vault-card__alt"
        disabled={busy}
        onClick={() => void startOver("A forgotten master password cannot be recovered.").catch((e) => setErr(errMsg(e)))}
      >
        Forgot the master password?
      </button>
    </form>
  );
}

function Broken({ message }: { message: string }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <div>
      <h2 className="vault-card__title">The vault cannot be opened</h2>
      <div className="form-error">{message}</div>
      {err && <div className="form-error">{err}</div>}
      <button className="btn btn--primary vault-card__main" onClick={() => location.reload()}>
        Try again
      </button>
      <button
        type="button"
        className="btn btn--ghost vault-card__alt"
        onClick={() => void startOver("The saved data cannot be read.").catch((e) => setErr(errMsg(e)))}
      >
        Start over with an empty vault
      </button>
    </div>
  );
}
