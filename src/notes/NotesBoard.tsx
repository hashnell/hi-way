// All notes side by side, in a window of their own: the sidebar is narrow.

import { Icon } from "../components/Icon";
import { Modal } from "../dialogs/Modal";
import { openModal } from "../state/ui";
import { FilterChip, type NoteFilter, NoteCards, useNoteFilter } from "./NoteCard";
import { NewNoteBar, usePasteNote } from "./NotesPanel";

function NotesBoard({ init, close }: { init?: Partial<NoteFilter>; close: () => void }) {
  const f = useNoteFilter(init);
  const onPaste = usePasteNote();
  return (
    <Modal title="Notes" onClose={close} width={1100} className="notes-board">
      <div className="notes-board__top">
        <NewNoteBar />
        <div className="sidebar__search">
          <Icon name="search" size={13} />
          <input className="input input--bare" placeholder="Search notes" value={f.filter.q} onChange={(e) => f.change({ q: e.target.value })} spellCheck={false} data-autofocus />
        </div>
        <button className="btn" onClick={f.menu}>
          <Icon name="label" size={13} /> Filter
        </button>
        <FilterChip f={f} />
      </div>
      <div className="notes-board__list" tabIndex={0} onPaste={onPaste}>
        <NoteCards notes={f.shown} onLabel={(label) => f.change({ label, reminders: false })} />
        {!f.shown.length && <div className="tree-empty">{f.total ? "No matching notes" : "No notes yet. Paste a screenshot here with Ctrl+V, or take a note."}</div>}
      </div>
    </Modal>
  );
}

export function openNotesBoard(init?: Partial<NoteFilter>) {
  openModal((close) => <NotesBoard init={init} close={close} />);
}
