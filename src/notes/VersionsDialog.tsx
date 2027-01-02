// Earlier versions of a note: look at them, go back to one.

import { useState } from "react";
import { Modal } from "../dialogs/Modal";
import { cls } from "../lib/util";
import { useNotes } from "../state/notes";
import { openModal, toast } from "../state/ui";
import type { NoteDraft } from "./draft";
import { NoteBody } from "./NoteCard";
import { formatWhen } from "./reminders";

function VersionsDialog({ draft, close }: { draft: NoteDraft; close: () => void }) {
  const versions = useNotes((s) => s.notes.find((n) => n.id === draft.id))?.versions ?? [];
  const [i, setI] = useState(0);
  const v = versions[i];
  return (
    <Modal
      title="Version history"
      onClose={close}
      width={680}
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={!v}
            onClick={() => {
              draft.restore(v);
              close();
              toast.success("Earlier version restored", "The one before is in the version history.");
            }}
          >
            Restore this version
          </button>
        </>
      }
    >
      <div className="note-versions">
        <div className="note-versions__list" role="listbox" aria-label="Versions">
          {versions.map((x, j) => (
            <button key={j} type="button" role="option" aria-selected={i === j} className={cls("note-pop__row", i === j && "note-pop__row--on")} onClick={() => setI(j)}>
              {formatWhen(x.at)}
            </button>
          ))}
        </div>
        <div className="note-versions__view">{v && <NoteBody content={v} all />}</div>
      </div>
    </Modal>
  );
}

export function openVersions(draft: NoteDraft) {
  draft.save(); // what is there now is not an earlier version yet, but what it replaces is
  openModal((close) => <VersionsDialog draft={draft} close={close} />);
}
