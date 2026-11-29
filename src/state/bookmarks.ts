// Global SFTP bookmarks ("location profiles"): a named local and/or remote directory.
// Shared by every session; kept in the encrypted vault.

import { create } from "zustand";
import { uuid } from "../lib/util";
import { vaultList } from "./vault";

export interface Bookmark {
  id: string;
  name: string;
  /** optional heading the bookmark is listed under */
  group: string;
  /** local directory to open; empty = leave the local side alone */
  local: string;
  /** remote directory to open; empty = leave the remote side alone */
  remote: string;
}

function clean(b: Partial<Bookmark>): Bookmark {
  return {
    id: typeof b.id === "string" && b.id ? b.id : uuid(),
    name: String(b.name ?? "").trim(),
    group: String(b.group ?? "").trim(),
    local: String(b.local ?? "").trim(),
    remote: String(b.remote ?? "").trim(),
  };
}

function parse(arr: unknown[]): Bookmark[] {
  return arr
    .filter((b): b is Partial<Bookmark> => !!b && typeof b === "object")
    .map(clean)
    .filter((b) => b.name && (b.local || b.remote));
}

interface BookmarkStore {
  bookmarks: Bookmark[];
  /** Adds a new bookmark, or replaces the one with the same id. */
  save: (b: Partial<Bookmark>) => void;
  remove: (id: string) => void;
  /** Moves a bookmark one place up (-1) or down (+1) within its group. */
  move: (id: string, dir: -1 | 1) => void;
}

export const useBookmarks = create<BookmarkStore>((set) => ({
  bookmarks: [],
  save: (b) =>
    set((s) => {
      const bm = clean(b);
      const i = s.bookmarks.findIndex((x) => x.id === bm.id);
      if (i < 0) return { bookmarks: [...s.bookmarks, bm] };
      const next = [...s.bookmarks];
      next[i] = bm;
      return { bookmarks: next };
    }),
  remove: (id) => set((s) => ({ bookmarks: s.bookmarks.filter((b) => b.id !== id) })),
  move: (id, dir) =>
    set((s) => {
      const i = s.bookmarks.findIndex((b) => b.id === id);
      if (i < 0) return s;
      const group = s.bookmarks[i].group;
      let j = i + dir;
      while (j >= 0 && j < s.bookmarks.length && s.bookmarks[j].group !== group) j += dir;
      if (j < 0 || j >= s.bookmarks.length) return s;
      const next = [...s.bookmarks];
      [next[i], next[j]] = [next[j], next[i]];
      return { bookmarks: next };
    }),
}));

const persist = vaultList("bookmarks", (items) => useBookmarks.setState({ bookmarks: parse(items) }));
useBookmarks.subscribe((s, prev) => {
  if (s.bookmarks !== prev.bookmarks) persist(s.bookmarks);
});

export const getBookmarks = () => useBookmarks.getState();

/** Items grouped by heading: ungrouped first, then groups in order of first appearance. */
export function groupBookmarks<T extends { group: string }>(list: T[]): { group: string; items: T[] }[] {
  const map = new Map<string, T[]>([["", []]]);
  for (const b of list) {
    if (!map.has(b.group)) map.set(b.group, []);
    map.get(b.group)!.push(b);
  }
  return [...map].filter(([, items]) => items.length).map(([group, items]) => ({ group, items }));
}
