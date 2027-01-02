// Notes at the bottom of the sidebar.

import { type ClipboardEvent, useState } from "react";
import { Icon } from "../components/Icon";
import { cls } from "../lib/util";
import { MAX_NOTES_HEIGHT, MIN_NOTES_HEIGHT, useSettings } from "../state/settings";
import { pastedImages } from "./images";
import { newItem, textToBody } from "./model";
import { FilterChip, NoteCards, useNoteFilter } from "./NoteCard";
import { openNote, openNoteWithDrawing, openNoteWithImages } from "./NoteEditor";
import { openNotesBoard } from "./NotesBoard";

/** Ctrl+V into a list of notes: a picture (a screenshot) or text becomes a new note. */
export function usePasteNote() {
  return (e: ClipboardEvent<HTMLElement>) => {
    const images = pastedImages(e.clipboardData);
    if (images.length) {
      e.preventDefault();
      void openNoteWithImages(images);
      return;
    }
    if (e.target instanceof HTMLInputElement) return; // text into the search field
    const text = e.clipboardData.getData("text/plain").trim();
    if (!text) return;
    e.preventDefault();
    openNote(null, { body: textToBody(text) });
  };
}

export function NewNoteBar() {
  return (
    <div className="note-new">
      <button type="button" className="note-new__main" title="New note (Ctrl+Shift+N)" onClick={() => openNote(null)}>
        Take a note…
      </button>
      <button type="button" className="icon-btn" title="New list" onClick={() => openNote(null, { mode: "list", items: [newItem()] })}>
        <Icon name="checkbox" size={15} />
      </button>
      <button type="button" className="icon-btn" title="New drawing" onClick={() => void openNoteWithDrawing()}>
        <Icon name="edit" size={15} />
      </button>
    </div>
  );
}

function Resizer() {
  return (
    <div
      className="notes__resizer"
      title="Drag to resize"
      onPointerDown={(e) => {
        e.preventDefault();
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const startY = e.clientY;
        // what is shown: in a low window it is less than the height set
        const startH = el.parentElement!.getBoundingClientRect().height;
        document.body.classList.add("resizing-row");
        const move = (ev: PointerEvent) =>
          useSettings.getState().set({ notesHeight: Math.round(Math.max(MIN_NOTES_HEIGHT, Math.min(MAX_NOTES_HEIGHT, startH + startY - ev.clientY))) });
        const up = () => {
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", up);
          el.removeEventListener("pointercancel", up);
          document.body.classList.remove("resizing-row");
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", up);
        el.addEventListener("pointercancel", up);
      }}
    />
  );
}

export function NotesPanel() {
  const collapsed = useSettings((s) => s.notesCollapsed);
  const height = useSettings((s) => s.notesHeight);
  const [search, setSearch] = useState(false);
  const f = useNoteFilter();
  const onPaste = usePasteNote();
  const set = useSettings.getState().set;

  return (
    <section className={cls("notes", collapsed && "notes--collapsed")} style={collapsed ? undefined : { height }} aria-label="Notes" onPaste={onPaste}>
      {!collapsed && <Resizer />}
      <div className="conns__head notes__head" onClick={() => set({ notesCollapsed: !collapsed })}>
        <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={12} />
        <span>Notes</span>
        {f.total > 0 && <span className="tree-count">{f.total}</span>}
        <span className="notes__tools" onClick={(e) => e.stopPropagation()}>
          {!collapsed && f.total > 0 && (
            <>
              <button
                className={cls("icon-btn", search && "icon-btn--on")}
                title="Search notes"
                onClick={() => {
                  setSearch(!search);
                  f.change({ q: "" });
                }}
              >
                <Icon name="search" size={13} />
              </button>
              <button className={cls("icon-btn", f.active && "icon-btn--on")} title="Labels and reminders" onClick={f.menu}>
                <Icon name="label" size={13} />
              </button>
            </>
          )}
          <button className="icon-btn" title="All notes" onClick={() => openNotesBoard()}>
            <Icon name="grid" size={13} />
          </button>
        </span>
      </div>
      {!collapsed && (
        <>
          {search && (
            <div className="sidebar__search">
              <Icon name="search" size={13} />
              <input
                className="input input--bare"
                placeholder="Search notes"
                value={f.filter.q}
                autoFocus
                spellCheck={false}
                onChange={(e) => f.change({ q: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key !== "Escape") return;
                  setSearch(false);
                  f.change({ q: "" });
                }}
              />
            </div>
          )}
          <NewNoteBar />
          <FilterChip f={f} />
          <div className="notes__list" tabIndex={0} aria-label="Notes: paste a picture or text for a new one">
            <NoteCards notes={f.shown} onLabel={(label) => f.change({ label, reminders: false })} />
            {!f.shown.length && (
              <div className="notes__empty">{f.total ? "No matching notes" : "Click here and press Ctrl+V to paste a screenshot, or take a note."}</div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
