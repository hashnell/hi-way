// Export a backup file (JSON): basic = settings only; advanced = settings + the encrypted vault.

import { type FormEvent, useState } from "react";
import { exportAdvanced, exportBasic } from "../api";
import { MIN_PASSWORD, newPasswordError } from "../components/VaultGate";
import { cls, errMsg } from "../lib/util";
import { exportableSettings } from "../state/settings";
import { openModal, toast } from "../state/ui";
import { useVault } from "../state/vault";
import { Modal } from "./Modal";

type Kind = "basic" | "advanced";

function ExportDialog({ close }: { close: () => void }) {
  const vaultMode = useVault((s) => s.mode);
  const [kind, setKind] = useState<Kind>("basic");
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [current, setCurrent] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsCurrent = kind === "advanced" && vaultMode === "password";

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (kind === "advanced") {
      if (needsCurrent && !current) return setErr("Enter your master password");
      const bad = newPasswordError(pw, confirm);
      if (bad) return setErr(bad);
    }
    setErr(null);
    // the backend checks the passwords, then shows the save dialog itself: busy until it closes
    setBusy(true);
    try {
      const exportedAt = new Date().toISOString();
      const written =
        kind === "basic"
          ? await exportBasic(exportableSettings(), exportedAt)
          : await exportAdvanced(exportableSettings(), exportedAt, pw, needsCurrent ? current : null);
      if (written === null) return setBusy(false); // save dialog cancelled
      toast.success(kind === "basic" ? "Settings exported" : "All data exported", written);
      close();
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };

  const choice = (k: Kind, title: string, desc: string) => (
    <label className={cls("export-choice", kind === k && "export-choice--on")}>
      <input type="radio" name="export-kind" checked={kind === k} onChange={() => (setKind(k), setErr(null))} disabled={busy} />
      <span>
        <span className="export-choice__title">{title}</span>
        <span className="export-choice__desc">{desc}</span>
      </span>
    </label>
  );

  const field = (label: string, value: string, set: (v: string) => void) => (
    <label className="field">
      <span className="field__label">{label}</span>
      <input className="input" type="password" value={value} onChange={(e) => (set(e.target.value), setErr(null))} disabled={busy} />
    </label>
  );

  return (
    <Modal
      title="Export"
      onClose={close}
      width={500}
      footer={
        <>
          <button className="btn" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn--primary" onClick={() => void submit()} disabled={busy}>
            {busy ? "Exporting…" : "Export…"}
          </button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)}>
        <div className="export-choices">
          {choice("basic", "Basic — settings", "Appearance, terminal font and theme, behaviour, prefix key. Nothing secret.")}
          {choice(
            "advanced",
            "Advanced — all data",
            "Settings plus the vault: saved sessions with their passwords, folders, SFTP bookmarks, snippets, notes with their pictures, and quick-connect history.",
          )}
        </div>
        {kind === "advanced" && (
          <div className="form-grid export-passwords">
            {needsCurrent && <div className="field--wide">{field("Your master password", current, setCurrent)}</div>}
            {field("Export password", pw, setPw)}
            {field("Repeat it", confirm, setConfirm)}
            <div className="hint field--wide">
              The vault part of the file is encrypted with this password (at least {MIN_PASSWORD} characters), so the
              file can be opened on another PC. It cannot be recovered if you forget it.
            </div>
          </div>
        )}
        {err && <div className="form-error">{err}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

export function openExportDialog() {
  openModal((close) => <ExportDialog close={close} />);
}
