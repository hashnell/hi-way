// Notes, as shown in the sidebar: kept in the encrypted vault, like snippets.

import { create } from "zustand";
import { noteLock, noteUnlock } from "../api";
import { uuid } from "../lib/util";
import { forgetImages } from "../notes/images";
import { type Note, type NoteMeta, contentOf, parseNotes, withoutHidden } from "../notes/model";
import { toast } from "./ui";
import { flushVaultLists, listSaved, vaultList } from "./vault";

interface NotesStore {
  /** newest first */
  notes: Note[];
  /** Adds a note, or replaces the one with the same id. */
  put: (n: Note) => void;
  /** Changes what Undo does not cover: pin, colour, labels, reminder. */
  setMeta: (id: string, patch: Partial<NoteMeta>) => void;
  duplicate: (id: string) => void;
  remove: (id: string) => void;
}

export const useNotes = create<NotesStore>((set) => ({
  notes: [],
  put: (n) => set((s) => ({ notes: s.notes.some((x) => x.id === n.id) ? s.notes.map((x) => (x.id === n.id ? n : x)) : [n, ...s.notes] })),
  setMeta: (id, patch) => set((s) => ({ notes: s.notes.map((x) => (x.id === id ? { ...x, ...patch } : x)) })),
  duplicate: (id) => {
    const n = getNotes().notes.find((x) => x.id === id);
    if (!n || n.withheld) return;
    // the images are shared: a file goes only when no note uses it any more
    const copy: Note = { ...n, id: uuid(), pinned: false, reminder: null, versions: [], created: Date.now(), updated: Date.now() };
    set((s) => ({ notes: [copy, ...s.notes] }));
    if (copy.lock) lockNote(copy.id);
  },
  remove: (id) => set((s) => ({ notes: s.notes.filter((x) => x.id !== id) })),
}));

const persist = vaultList("notes", (items) => useNotes.setState({ notes: parseNotes(items) }));
/** what changes is which notes are open, not what the vault has to hold */
let quiet = false;
useNotes.subscribe((s, prev) => {
  if (s.notes !== prev.notes && !quiet) persist(s.notes);
});

export const getNotes = () => useNotes.getState();

// ── locked notes ──

function show(note: Note) {
  quiet = true;
  try {
    useNotes.setState((s) => ({ notes: s.notes.map((n) => (n.id === note.id ? note : n)) }));
  } finally {
    quiet = false;
  }
}

/** One after the other, and a note is opened again only once it is locked. */
let locking: Promise<void> = Promise.resolve();

/**
 * Puts the lock of a note in force, once what was changed in it is saved: when it is given one,
 * and each time it is closed. `complete`: resolves when its last changes are in the list.
 */
export function lockNote(id: string, complete?: Promise<void>) {
  const lock = async () => {
    await complete;
    await flushVaultLists();
    // Not saved (a message says why): what is here is the only copy. It stays, out of sight, and
    // goes out with the next change to any note.
    if (!listSaved("notes")) return;
    await noteLock(id);
    const n = getNotes().notes.find((x) => x.id === id);
    if (n?.lock !== "hidden") return;
    forgetImages([n, ...n.versions].flatMap((c) => c.images.map((i) => i.id)));
    show(withoutHidden(n));
  };
  locking = locking.then(lock).catch((e) => void toast.error("Could not lock the note", e));
}

/**
 * Opens a locked note: resolves to all of it, and it can be changed and deleted until `lockNote`.
 * Rejects if the password is wrong.
 */
export async function unlockNote(id: string, password: string): Promise<Note> {
  await locking;
  const [full] = parseNotes([await noteUnlock(id, password)]);
  const here = getNotes().notes.find((n) => n.id === id);
  if (!full || !here) throw new Error("This note is no longer there");
  // newer than what the vault has: it could not be saved when the note was closed
  if (!here.withheld && here.updated > full.updated) return here;
  const note: Note = { ...here, ...contentOf(full), versions: full.versions, withheld: undefined };
  show(note);
  return note;
}

/** Every label in use, in alphabetical order. */
export const allLabels = (notes: Note[]) => [...new Set(notes.flatMap((n) => n.labels))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
