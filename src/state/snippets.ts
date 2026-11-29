// Global code snippets: named text pasted into the focused terminal pane (SSH or local shell).
// Shared by every session; kept in the encrypted vault.

import { create } from "zustand";
import { uuid } from "../lib/util";
import { vaultList } from "./vault";

export interface Snippet {
  id: string;
  name: string;
  /** optional heading the snippet is listed under */
  group: string;
  /** text to paste; may span several lines */
  body: string;
  /** press Enter after pasting */
  run: boolean;
}

function clean(s: Partial<Snippet>): Snippet {
  return {
    id: typeof s.id === "string" && s.id ? s.id : uuid(),
    name: String(s.name ?? "").trim(),
    group: String(s.group ?? "").trim(),
    // keep inner formatting as typed; trailing newlines would press Enter on their own
    body: String(s.body ?? "")
      .replace(/\r\n?/g, "\n")
      .replace(/\n+$/, ""),
    run: !!s.run,
  };
}

function parse(arr: unknown[]): Snippet[] {
  return arr
    .filter((s): s is Partial<Snippet> => !!s && typeof s === "object")
    .map(clean)
    .filter((s) => s.name && s.body);
}

interface SnippetStore {
  snippets: Snippet[];
  /** Adds a new snippet, or replaces the one with the same id. */
  save: (s: Partial<Snippet>) => void;
  remove: (id: string) => void;
  /** Moves a snippet one place up (-1) or down (+1) within its group. */
  move: (id: string, dir: -1 | 1) => void;
}

export const useSnippets = create<SnippetStore>((set) => ({
  snippets: [],
  save: (s) =>
    set((st) => {
      const sn = clean(s);
      const i = st.snippets.findIndex((x) => x.id === sn.id);
      if (i < 0) return { snippets: [...st.snippets, sn] };
      const next = [...st.snippets];
      next[i] = sn;
      return { snippets: next };
    }),
  remove: (id) => set((st) => ({ snippets: st.snippets.filter((s) => s.id !== id) })),
  move: (id, dir) =>
    set((st) => {
      const i = st.snippets.findIndex((s) => s.id === id);
      if (i < 0) return st;
      const group = st.snippets[i].group;
      let j = i + dir;
      while (j >= 0 && j < st.snippets.length && st.snippets[j].group !== group) j += dir;
      if (j < 0 || j >= st.snippets.length) return st;
      const next = [...st.snippets];
      [next[i], next[j]] = [next[j], next[i]];
      return { snippets: next };
    }),
}));

const persist = vaultList("snippets", (items) => useSnippets.setState({ snippets: parse(items) }));
useSnippets.subscribe((s, prev) => {
  if (s.snippets !== prev.snippets) persist(s.snippets);
});

export const getSnippets = () => useSnippets.getState();
