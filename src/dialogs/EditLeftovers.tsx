// Copies of remote files opened in an editor whose last changes may not have reached the server.
// Hi-Way deletes every other copy by itself; about these the user decides.
import { useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { type EditLeftover, editTempDiscard, editTempLeftovers } from "../api";
import { openModal, toast } from "../state/ui";
import { confirmDialog, Modal } from "./Modal";

function LeftoversBody({ initial, close }: { initial: EditLeftover[]; close: () => void }) {
  const [items, setItems] = useState(initial);

  const remove = async (which: EditLeftover[]) => {
    const ok = await confirmDialog({
      title: which.length === 1 ? "Delete this copy?" : `Delete ${which.length} copies?`,
      message: (
        <>
          {which.length === 1 ? <code>{which[0].name}</code> : "All listed files"} will be deleted from this PC, not moved to the Recycle Bin.
          Changes that are not on the server are lost.
        </>
      ),
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const gone = new Set<string>();
    for (const f of which) {
      try {
        await editTempDiscard(f.path);
        gone.add(f.path);
      } catch (e) {
        toast.error(`Could not delete ${f.name}`, e);
      }
    }
    const left = items.filter((f) => !gone.has(f.path));
    setItems(left);
    if (!left.length) close();
  };

  return (
    <Modal
      title="Edited files that may not be on the server"
      onClose={close}
      width={560}
      footer={
        <>
          <button className="btn btn--danger-outline" onClick={() => void remove(items)}>
            {items.length === 1 ? "Delete" : "Delete all"}
          </button>
          <button className="btn btn--primary" onClick={close} data-autofocus>
            Keep for now
          </button>
        </>
      }
    >
      <p className="muted">
        The last changes to {items.length === 1 ? "this file" : "these files"} may not have been uploaded. {items.length === 1 ? "The copy stays" : "The copies stay"}{" "}
        on this PC, unencrypted, until you delete {items.length === 1 ? "it" : "them"}; Hi-Way asks again when it starts.
      </p>
      <ul className="leftovers">
        {items.map((f) => (
          <li key={f.path}>
            <div className="leftovers__file">
              <strong>{f.name}</strong>
              {f.modified != null && <span className="muted"> · saved {new Date(f.modified).toLocaleString()}</span>}
              <div className="leftovers__path mono">{f.path}</div>
            </div>
            <button className="btn btn--sm" onClick={() => revealItemInDir(f.path).catch((e) => toast.error("Could not open the folder", e))}>
              Show in folder
            </button>
            {items.length > 1 && (
              <button className="btn btn--sm btn--ghost" onClick={() => void remove([f])}>
                Delete…
              </button>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

export function showEditLeftovers(items: EditLeftover[]) {
  if (items.length) openModal((close) => <LeftoversBody initial={items} close={close} />);
}

let checked = false;
/** Once per run: removes what a crash left in the temp folder, and asks about what is worth keeping. */
export async function checkEditLeftovers() {
  if (checked) return;
  checked = true;
  try {
    showEditLeftovers(await editTempLeftovers());
  } catch (e) {
    toast.error("Could not clean up the temporary copies of edited files", e);
  }
}
