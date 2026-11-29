// Set / change / remove the master password (opened from Settings).

import { type FormEvent, useState } from "react";
import { vaultSetPassword } from "../api";
import { MIN_PASSWORD, newPasswordError } from "../components/VaultGate";
import { errMsg } from "../lib/util";
import { getVault } from "../state/vault";
import { openModal, toast } from "../state/ui";
import { Modal } from "./Modal";

type Action = "set" | "change" | "remove";

const TITLES: Record<Action, string> = {
  set: "Set a master password",
  change: "Change the master password",
  remove: "Remove the master password",
};

function PasswordDialog({ action, close }: { action: Action; close: () => void }) {
  const [current, setCurrent] = useState("");
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsCurrent = action !== "set";
  const needsNew = action !== "remove";

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (needsCurrent && !current) return setErr("Enter the current master password");
    if (needsNew) {
      const bad = newPasswordError(pw, confirm);
      if (bad) return setErr(bad);
    }
    setBusy(true);
    setErr(null);
    try {
      getVault().set(await vaultSetPassword(needsCurrent ? current : null, needsNew ? pw : null));
      toast.success(
        action === "remove" ? "Master password removed" : action === "set" ? "Master password set" : "Master password changed",
        action === "remove" ? "The vault now opens with your Windows account alone." : "It will be asked for the next time Hi-Way starts.",
      );
      close();
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };

  const field = (label: string, value: string, set: (v: string) => void, autoFocus = false) => (
    <label className="field">
      <span className="field__label">{label}</span>
      <input
        className="input"
        type="password"
        value={value}
        onChange={(e) => (set(e.target.value), setErr(null))}
        disabled={busy}
        data-autofocus={autoFocus || undefined}
      />
    </label>
  );

  return (
    <Modal
      title={TITLES[action]}
      onClose={close}
      width={420}
      danger={action === "remove"}
      footer={
        <>
          <button className="btn" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button className={action === "remove" ? "btn btn--danger" : "btn btn--primary"} onClick={() => void submit()} disabled={busy}>
            {busy ? "Working…" : action === "remove" ? "Remove" : "Save"}
          </button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)}>
        {needsCurrent && field("Current master password", current, setCurrent, true)}
        {needsNew && field(action === "change" ? "New master password" : "Master password", pw, setPw, !needsCurrent)}
        {needsNew && field("Repeat it", confirm, setConfirm)}
        <div className="hint">
          {action === "remove"
            ? "Without a master password the vault stays encrypted, but opens by itself for your Windows account."
            : `At least ${MIN_PASSWORD} characters. A forgotten master password cannot be recovered — the vault can only be started over, empty.`}
        </div>
        {err && <div className="form-error">{err}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

export function openMasterPasswordDialog(action: Action) {
  openModal((close) => <PasswordDialog action={action} close={close} />);
}
