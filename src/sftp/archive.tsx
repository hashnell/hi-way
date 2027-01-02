// Compress / extract on the server: the dialog and the messages. The work is done by the
// server's own tools, see src-tauri/src/sftp/archive.rs.
import { useState } from "react";
import { sftpCompress, sftpExtract, transferCancel } from "../api";
import { Modal } from "../dialogs/Modal";
import { cls, errMsg, uuid } from "../lib/util";
import { openModal, toast, useUi } from "../state/ui";
import { baseName } from "./paths";

const FORMATS = [".tar.gz", ".zip"] as const;
type Format = (typeof FORMATS)[number];

function CompressForm(props: { suggested: string; count: number; taken: Set<string>; done: (name: string | null) => void }) {
  const [name, setName] = useState(props.suggested);
  const [format, setFormat] = useState<Format>(".tar.gz");
  const [err, setErr] = useState<string | null>(null);

  // an ending typed by hand chooses the format
  const type = (v: string) => {
    setErr(null);
    const end = FORMATS.find((f) => v.toLowerCase().endsWith(f) && v.length > f.length);
    if (end) setFormat(end);
    setName(end ? v.slice(0, -end.length) : v);
  };
  const submit = () => {
    const full = name.trim() + format;
    if (!name.trim()) return setErr("Name required");
    if (name.includes("/")) return setErr("Name must not contain /");
    if (props.taken.has(full)) return setErr(`${full} already exists`);
    props.done(full);
  };
  return (
    <Modal
      title={props.count === 1 ? "Compress on the server" : `Compress ${props.count} items on the server`}
      onClose={() => props.done(null)}
      footer={
        <>
          <button className="btn" onClick={() => props.done(null)}>
            Cancel
          </button>
          <button className="btn btn--primary" onClick={submit}>
            Compress
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span className="field__label">Archive name</span>
          <input className="input" value={name} onChange={(e) => type(e.target.value)} onFocus={(e) => e.target.select()} spellCheck={false} data-autofocus />
        </label>
        <div className="radio-row">
          {FORMATS.map((f) => (
            <label key={f} className={cls("radio-pill", format === f && "radio-pill--on")}>
              <input type="radio" name="format" checked={format === f} onChange={() => (setFormat(f), setErr(null))} />
              {f}
            </label>
          ))}
        </div>
        <div className="hint">It is made in this folder, by the server. Links are kept as links.</div>
        {err && <div className="form-error">{err}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

export function askArchiveName(opts: { suggested: string; count: number; taken: Set<string> }): Promise<string | null> {
  return new Promise((resolve) => {
    openModal(
      (close) => (
        <CompressForm
          {...opts}
          done={(v) => {
            close();
            resolve(v);
          }}
        />
      ),
      () => resolve(null),
    );
  });
}

/** Runs `work` behind a message with a Cancel button. Null if it failed or was cancelled. */
async function withProgress<T>(text: string, failed: string, work: (opId: string) => Promise<T>): Promise<T | null> {
  const opId = uuid();
  let cancelled = false;
  const id = useUi.getState().pushToast({
    kind: "progress",
    text,
    actions: [
      {
        label: "Cancel",
        onClick: () => {
          cancelled = true;
          transferCancel(opId).catch(() => {});
        },
      },
    ],
  });
  try {
    return await work(opId);
  } catch (e) {
    if (cancelled || errMsg(e) === "CANCELLED") toast.info("Cancelled", "Nothing was left behind on the server.");
    else toast.error(failed, e);
    return null;
  } finally {
    toast.dismiss(id);
  }
}

/** Returns the path of the new archive. */
export async function compress(sftpId: string, dir: string, names: string[], name: string): Promise<string | null> {
  const r = await withProgress(`Compressing into ${name}…`, `Could not make ${name}`, (op) => sftpCompress(sftpId, dir, names, name, op));
  if (!r) return null;
  if (r.changed) toast.warn(`${name} is ready, but not all of it may be good`, "A file changed while it was being read (a log that is written to, for example).");
  else toast.success(`${name} is ready`);
  return r.path;
}

/** Returns the path of what came out: the folder made for it, or the folder it is in. */
export async function extract(sftpId: string, path: string, here: boolean): Promise<string | null> {
  const name = baseName(path);
  const r = await withProgress(`Extracting ${name}…`, `Could not extract ${name}`, (op) => sftpExtract(sftpId, path, here, op));
  if (!r) return null;
  if (r.clashes)
    toast.warn(
      `${name} is in a folder of its own: ${baseName(r.path)}`,
      `${r.clashes === 1 ? "One name in it is" : `${r.clashes} names in it are`} already taken here, and nothing is replaced.`,
    );
  else toast.success(`${name} is extracted`);
  return r.path;
}
