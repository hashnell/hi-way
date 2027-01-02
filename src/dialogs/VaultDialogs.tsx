// Set / change / remove the master password (opened from Settings).

import { type FormEvent, useState } from "react";
import { vaultOlderCopies, vaultSetPassword } from "../api";
import { MIN_PASSWORD, newPasswordError } from "../components/VaultGate";
import { errMsg } from "../lib/util";
import { getNotes } from "../state/notes";
import { flushVaultLists, getVault, hydrateVaultLists } from "../state/vault";
import { openModal, toast } from "../state/ui";
import { Modal } from "./Modal";

type Action = "set" | "change" | "remove";

const TITLES: Record<Action, string> = {
  set: "Set a master password",
  change: "Change the master password",
  remove: "Remove the master password",
};

/** Copies made before the password was set hold older saved passwords, and open without the new one. */
async function warnOfOlderCopies() {
  const names = await vaultOlderCopies().catch(() => []);
  if (!names.length) return;
  toast.warn(
    names.length === 1 ? "An older copy of the vault is not protected by this password" : "Older copies of the vault are not protected by this password",
    `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} in %APPDATA%\\Hi-Way. Delete ${names.length === 1 ? "it" : "them"} if you no longer need ${names.length === 1 ? "it" : "them"}.`,
  );
}

function PasswordDialog({ action, close, onDone }: { action: Action; close: () => void; onDone?: () => void }) {
  const [current, setCurrent] = useState("");
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsCurrent = action !== "set";
  const needsNew = action !== "remove";
  const [lockedNotes] = useState(() => getNotes().notes.some((n) => n.lock));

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
      if (!needsNew && lockedNotes) {
        // the backend took the locks off: get the notes again, now with what was hidden
        await flushVaultLists();
        await hydrateVaultLists();
      }
      toast.success(
        action === "remove" ? "Master password removed" : action === "set" ? "Master password set" : "Master password changed",
        action === "remove" ? "The vault now opens with your Windows account alone." : "It will be asked for the next time Hi-Way starts.",
      );
      close();
      if (needsNew) void warnOfOlderCopies();
      onDone?.();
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
            ? `Without a master password the vault stays encrypted, but opens by itself for your Windows account.${lockedNotes ? " Your locked notes will no longer be locked." : ""}`
            : `At least ${MIN_PASSWORD} characters. A forgotten master password cannot be recovered — the vault can only be started over, empty.`}
        </div>
        {err && <div className="form-error">{err}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

export function openMasterPasswordDialog(action: Action, onDone?: () => void) {
  openModal((close) => <PasswordDialog action={action} close={close} onDone={onDone} />);
}
