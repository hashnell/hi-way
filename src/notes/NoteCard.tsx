// Notes as cards: in the sidebar and in the "All notes" window.

import { type ReactNode, useState } from "react";
import { Icon } from "../components/Icon";
import { cls } from "../lib/util";
import { allLabels, getNotes, lockNote, useNotes } from "../state/notes";
import { type MenuItem, showMenu, toast } from "../state/ui";
import { useImage } from "./images";
import { type Block, type Note, type NoteContent, type NoteImage, type Run, bodyText, isEmpty, matchesNote, noteColorVar, noteName } from "./model";
import { openLockDialog, removeLock } from "./LockDialogs";
import { copyNote, deleteNote, openNote } from "./NoteEditor";
import { formatWhen } from "./reminders";

const MAX_LINES = 10;
const MAX_ITEMS = 8;
const MAX_THUMBS = 4;

function Thumb({ image, alone, onOpen }: { image: NoteImage; alone: boolean; onOpen?: () => void }) {
  const { url, failed } = useImage(image.id, "thumb");
  const style = alone ? { aspectRatio: `${image.w} / ${image.h}` } : undefined;
  const picture = url ? <img src={url} alt="" draggable={false} /> : failed ? <span className="muted">Picture missing</span> : null;
  return onOpen ? (
    <button type="button" className="note-thumb" style={style} title="Show full size" disabled={failed} onClick={onOpen}>
      {picture}
    </button>
  ) : (
    <span className="note-thumb" style={style}>
      {picture}
    </span>
  );
}

function RunText({ r }: { r: Run }) {
  let out: ReactNode = r.s;
  if (r.u) out = <u>{out}</u>;
  if (r.i) out = <i>{out}</i>;
  if (r.b) out = <b>{out}</b>;
  return out;
}

const Line = ({ b }: { b: Block }) => (
  <div className={cls("note-line", b.k !== "p" && `note-line--${b.k}`)}>{b.r.length ? b.r.map((r, i) => <RunText key={i} r={r} />) : "\u00a0"}</div>
);

/** What is in a note, to look at. `onTick`: the checkboxes work, `onPicture`: the pictures open. `all`: nothing is left out. */
export function NoteBody(props: { content: NoteContent; all?: boolean; onTick?: (id: string) => void; onPicture?: (i: number) => void }) {
  const { content, all, onTick, onPicture } = props;
  const pics = all ? content.images : content.images.slice(0, MAX_THUMBS);
  const todo = content.items.filter((i) => !i.done);
  const done = content.items.filter((i) => i.done);
  const items = all ? [...todo, ...done] : todo.slice(0, MAX_ITEMS);
  return (
    <>
      {pics.length > 0 && (
        <div className={cls("note-thumbs", pics.length > 1 && "note-thumbs--many")}>
          {pics.map((im, i) => (
            <Thumb key={`${im.id}:${i}`} image={im} alone={pics.length === 1} onOpen={onPicture && (() => onPicture(i))} />
          ))}
        </div>
      )}
      {content.title.trim() && <div className="note-card__title">{content.title}</div>}
      {content.mode === "text" ? (
        // only a picture or a title: no empty line under it
        bodyText(content.body).trim() && <div className={cls("note-card__text", !all && "note-card__text--clip")}>
          {(all ? content.body : content.body.slice(0, MAX_LINES)).map((b, i) => (
            <Line key={i} b={b} />
          ))}
        </div>
      ) : (
        <div className="note-card__items">
          {items.map((i) => (
            <div key={i.id} className={cls("note-card__item", i.done && "note-card__item--done")}>
              {/* only the box ticks: a click on the text opens the note, like anywhere else on the card */}
              <input type="checkbox" aria-label={i.text || "Item"} checked={i.done} disabled={!onTick} onClick={(e) => e.stopPropagation()} onChange={() => onTick?.(i.id)} />
              <span>{i.text}</span>
            </div>
          ))}
          {!all && (todo.length > items.length || done.length > 0) && (
            <div className="muted note-card__more">
              {[todo.length > items.length && `+ ${todo.length - items.length} more`, done.length > 0 && `${done.length} ticked`].filter(Boolean).join(" · ")}
            </div>
          )}
        </div>
      )}
      {!all && content.images.length > pics.length && <div className="muted note-card__more">+ {content.images.length - pics.length} more pictures</div>}
    </>
  );
}

function NoteCard({ note, onLabel }: { note: Note; onLabel: (label: string) => void }) {
  const { setMeta, duplicate } = getNotes();
  const pin = () => setMeta(note.id, { pinned: !note.pinned });
  // also while it is open: this list is there for all to see
  const hidden = note.lock === "hidden";
  const lock = () =>
    void openLockDialog({
      lock: null,
      onLock: (how) => {
        setMeta(note.id, { lock: how });
        lockNote(note.id);
        toast.success("Note locked");
      },
    });
  return (
    <div
      className={cls("note-card", note.color && "note--tinted")}
      style={{ background: noteColorVar(note.color) }}
      role="button"
      tabIndex={0}
      aria-label={note.lock ? `${noteName(note)} (locked)` : note.title || "Note"}
      onClick={() => openNote(note)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openNote(note);
        } else if (e.key === "Delete") void deleteNote(note);
      }}
      onContextMenu={(e) => {
        e.stopPropagation();
        showMenu(e, [
          { label: "Open", shortcut: "Enter", onClick: () => openNote(note) },
          { label: note.pinned ? "Unpin" : "Pin", onClick: pin },
          { label: "Copy text", disabled: hidden || isEmpty({ ...note, images: [] }), onClick: () => void copyNote(note) },
          { label: "Make a copy", disabled: hidden, onClick: () => duplicate(note.id) },
          note.lock ? { label: "Remove lock…", onClick: () => void removeLock(note) } : { label: "Lock…", disabled: isEmpty(note), onClick: lock },
          { separator: true },
          { label: "Delete…", shortcut: "Del", danger: true, onClick: () => void deleteNote(note) },
        ]);
      }}
    >
      {hidden ? (
        <>
          <div className="note-card__title">{noteName(note)}</div>
          <div className="muted">Content hidden</div>
        </>
      ) : (
        <NoteBody
          content={note}
          onTick={
            note.lock
              ? undefined
              : (id) => {
                  const n = getNotes().notes.find((x) => x.id === note.id);
                  if (n) getNotes().put({ ...n, items: n.items.map((i) => (i.id === id ? { ...i, done: !i.done } : i)), updated: Date.now() });
                }
          }
        />
      )}
      {!hidden && isEmpty(note) && <div className="muted">Empty note</div>}
      {(note.lock || note.reminder || note.labels.length > 0) && (
        <div className="note-card__chips">
          {note.lock && (
            <span className="note-chip" title="The master password unlocks this note">
              <Icon name="lock" size={11} /> Locked
            </span>
          )}
          {note.reminder && (
            <span className={cls("note-chip", note.reminder.done && "note-chip--done")} title={note.reminder.done ? "This reminder has come up" : "Reminder"}>
              <Icon name="bell" size={11} /> {formatWhen(note.reminder.at)}
            </span>
          )}
          {note.labels.map((l) => (
            <button
              key={l}
              type="button"
              className="note-chip"
              title={`Show notes labelled “${l}”`}
              onClick={(e) => {
                e.stopPropagation();
                onLabel(l);
              }}
            >
              {l}
            </button>
          ))}
        </div>
      )}
      <button
        type="button"
        className={cls("icon-btn note-card__pin", note.pinned && "note-card__pin--on")}
        title={note.pinned ? "Unpin" : "Pin"}
        onClick={(e) => {
          e.stopPropagation();
          pin();
        }}
      >
        <Icon name="pin" size={14} />
      </button>
    </div>
  );
}

// ── which notes are shown ──

export interface NoteFilter {
  q: string;
  label: string | null;
  reminders: boolean;
}

export function useNoteFilter(init: Partial<NoteFilter> = {}) {
  const notes = useNotes((s) => s.notes);
  const [filter, set] = useState<NoteFilter>({ q: "", label: null, reminders: false, ...init });
  // a label that is gone from every note filters nothing
  const label = filter.label && notes.some((n) => n.labels.includes(filter.label!)) ? filter.label : null;
  const on = { ...filter, label };
  const shown = notes.filter((n) => (!label || n.labels.includes(label)) && (!on.reminders || !!n.reminder) && matchesNote(n, on.q));
  const change = (patch: Partial<NoteFilter>) => set((f) => ({ ...f, ...patch }));
  const menu = (e: React.MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const labels = allLabels(notes);
    const items: MenuItem[] = [
      { label: "All notes", checked: !label && !on.reminders, onClick: () => change({ label: null, reminders: false }) },
      { label: "With a reminder", checked: on.reminders, onClick: () => change({ label: null, reminders: true }) },
      ...(labels.length ? [{ header: true, label: "Labels" }] : []),
      ...labels.map((l) => ({ label: l, checked: l === label, onClick: () => change({ label: l, reminders: false }) })),
    ];
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, items);
  };
  return { total: notes.length, filter: on, shown, change, menu, active: !!label || on.reminders };
}

/** The label (or "reminders") the list is narrowed to, with a way out. */
export function FilterChip({ f }: { f: ReturnType<typeof useNoteFilter> }) {
  if (!f.active) return null;
  return (
    <button type="button" className="note-chip note-chip--filter" title="Show all notes" onClick={() => f.change({ label: null, reminders: false })}>
      <Icon name={f.filter.label ? "label" : "bell"} size={11} /> {f.filter.label ?? "With a reminder"} ✕
    </button>
  );
}

/** Pinned notes first, under a heading if there are others too. */
export function NoteCards({ notes, onLabel }: { notes: Note[]; onLabel: (label: string) => void }) {
  const pinned = notes.filter((n) => n.pinned);
  const others = notes.filter((n) => !n.pinned);
  const group = (list: Note[]) => (
    <div className="note-cards">
      {list.map((n) => (
        <NoteCard key={n.id} note={n} onLabel={onLabel} />
      ))}
    </div>
  );
  return (
    <>
      {pinned.length > 0 && (
        <>
          <div className="notes__group">Pinned</div>
          {group(pinned)}
          {others.length > 0 && <div className="notes__group">Others</div>}
        </>
      )}
      {others.length > 0 && group(others)}
    </>
  );
}
