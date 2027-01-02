// Locking notes with the master password: how a note is to be locked, and the question for the
// password when a locked one is opened, deleted or to lose its lock.

import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { confirmDialog, Modal } from "../dialogs/Modal";
import { openMasterPasswordDialog } from "../dialogs/VaultDialogs";
import { cls, errMsg } from "../lib/util";
import { getNotes, lockNote, unlockNote } from "../state/notes";
import { openModal, toast } from "../state/ui";
import { getVault } from "../state/vault";
import { openImageViewer } from "./ImageViewer";
import { type Note, type NoteLock, noteColorVar, noteName } from "./model";
import { NoteBody } from "./NoteCard";

interface LockOptions {
  /** as it is locked now */
  lock: NoteLock | null;
  onLock: (lock: NoteLock) => void;
  /** only for a note that has a lock, and is open */
  onRemove?: () => void;
}

function LockDialog({ lock, onLock, onRemove, close, cancel }: LockOptions & { close: () => void; cancel: () => void }) {
  const [hide, setHide] = useState(lock === "hidden");
  const submit = () => {
    close();
    onLock(hide ? "hidden" : "shown");
  };
  return (
    <Modal
      title="Lock note"
      onClose={cancel}
      width={420}
      footer={
        <>
          {onRemove && (
            <button
              className="btn note-lock__remove"
              onClick={() => {
                close();
                onRemove();
              }}
            >
              Remove lock
            </button>
          )}
          <button className="btn" onClick={cancel}>
            Cancel
          </button>
          <button className="btn btn--primary" data-autofocus onClick={submit}>
            Lock
          </button>
        </>
      }
    >
      <p className="note-lock__text">Your master password unlocks the note. It is locked again each time it is closed.</p>
      <label className="check">
        <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} />
        <span>Hide the content while it is locked</span>
      </label>
      <div className="hint">
        {hide
          ? "Only the title, labels and reminder can be seen without the password."
          : "The note can be read without the password, but not changed or deleted."}
      </div>
    </Modal>
  );
}

/** Asks how to lock a note, after a master password is set if there is none yet. */
export async function openLockDialog(opts: LockOptions) {
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const back = () => void requestAnimationFrame(() => before?.isConnected && before.focus());
  const ask = () =>
    void openModal(
      (close) => (
        <LockDialog
          {...opts}
          close={close}
          cancel={() => {
            close();
            back();
          }}
        />
      ),
      back,
    );
  if (getVault().mode === "password") return ask();
  const ok = await confirmDialog({
    title: "Set a master password first",
    message: "Locked notes open with Hi-Way's master password, and there is none yet. It will also be asked for each time Hi-Way starts.",
    confirmLabel: "Set master password…",
  });
  if (ok) openMasterPasswordDialog("set", ask);
  else back();
}

function UnlockDialog(props: {
  note: Note;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  width?: number;
  done: (note: Note | null) => void;
}) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const gone = useRef(false);

  // a disabled field loses the keyboard: give it back after a wrong password
  useEffect(() => {
    if (err) input.current?.focus();
  }, [err]);
  useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!pw) return setErr("Enter your master password");
    setBusy(true);
    setErr(null);
    try {
      const note = await unlockNote(props.note.id, pw);
      // closed while the password was checked: nothing will close the note again
      if (gone.current) lockNote(note.id);
      else props.done(note);
    } catch (e) {
      setErr(errMsg(e));
      setPw("");
      setBusy(false);
    }
  };

  return (
    <Modal
      title={props.title}
      onClose={() => props.done(null)}
      danger={props.danger}
      width={props.width ?? 420}
      footer={
        <>
          <button className="btn" onClick={() => props.done(null)}>
            Cancel
          </button>
          <button className={cls("btn", props.danger ? "btn--danger" : "btn--primary")} disabled={busy} onClick={() => void submit()}>
            {busy ? "Checking…" : props.confirmLabel}
          </button>
        </>
      }
    >
      {props.children}
      <form onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span className="field__label">Master password</span>
          <input
            ref={input}
            className="input"
            type="password"
            value={pw}
            disabled={busy}
            data-autofocus
            onChange={(e) => (setPw(e.target.value), setErr(null))}
          />
        </label>
        {err && <div className="form-error">{err}</div>}
      </form>
    </Modal>
  );
}

/** Resolves to the whole note, open until `lockNote`; null = cancelled. */
function askToUnlock(
  note: Note,
  opts: { title: string; message: ReactNode; confirmLabel: string; danger?: boolean; width?: number; clickAway?: boolean },
): Promise<Note | null> {
  return new Promise((resolve) => {
    openModal(
      (close) => (
        <UnlockDialog
          note={note}
          title={opts.title}
          confirmLabel={opts.confirmLabel}
          danger={opts.danger}
          width={opts.width}
          done={(n) => {
            close();
            resolve(n);
          }}
        >
          {opts.message}
        </UnlockDialog>
      ),
      () => resolve(null),
      { clickAway: opts.clickAway },
    );
  });
}

/** A locked note, as far as it can be seen, with the way to open it. */
export function askToOpen(note: Note): Promise<Note | null> {
  return askToUnlock(note, {
    title: "Locked note",
    message:
      note.lock === "hidden" ? (
        <div className="confirm-msg note-lock__name">{noteName(note)}</div>
      ) : (
        <div className={cls("note-lock__view", note.color && "note--tinted")} style={{ background: noteColorVar(note.color) }}>
          <NoteBody content={note} all onPicture={(i) => openImageViewer(note.images, i)} />
        </div>
      ),
    confirmLabel: "Unlock",
    width: note.lock === "hidden" ? undefined : 620, // as wide as it will be when it is open
    clickAway: true,
  });
}

/** Deleting a locked note: the password is the confirmation. */
export async function deleteLocked(note: Note): Promise<boolean> {
  const n = await askToUnlock(note, {
    title: "Delete locked note?",
    message: (
      <div className="confirm-msg note-lock__text">
        Delete <b>{noteName(note)}</b> and everything in it? This cannot be undone.
      </div>
    ),
    confirmLabel: "Delete",
    danger: true,
  });
  if (!n) return false;
  getNotes().remove(n.id);
  lockNote(n.id);
  return true;
}

export async function removeLock(note: Note) {
  const n = await askToUnlock(note, {
    title: "Remove lock",
    message: (
      <div className="confirm-msg note-lock__text">
        <b>{noteName(note)}</b> will open without the password{note.lock === "hidden" && ", and its content can be seen in the list"}.
      </div>
    ),
    confirmLabel: "Remove lock",
  });
  if (!n) return;
  getNotes().setMeta(n.id, { lock: null });
  toast.success("Lock removed");
}
