// Quick-connect history (user@host:port entries), newest first; kept in the encrypted vault.

import { create } from "zustand";
import { vaultList } from "./vault";

const MAX = 15;

export const useQuickHistory = create<{ items: string[] }>(() => ({ items: [] }));

export function setQuickHistory(items: string[]) {
  useQuickHistory.setState({ items: items.slice(0, MAX) });
}

const persist = vaultList("quickHistory", (items) =>
  useQuickHistory.setState({ items: items.filter((x): x is string => typeof x === "string").slice(0, MAX) }),
);
useQuickHistory.subscribe((s, prev) => {
  if (s.items !== prev.items) persist(s.items);
});
