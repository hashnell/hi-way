// Vault state on the UI side: whether it is open, and the plumbing that keeps the UI's lists
// (bookmarks, snippets, notes, quick-connect history) in the encrypted vault instead of localStorage.

import { create } from "zustand";
import { type VaultItemKind, type VaultMode, type VaultStatus, vaultGetItems, vaultSetItems, vaultStatus } from "../api";
import { errMsg } from "../lib/util";
import { toast } from "./ui";

interface VaultState {
  /** "loading" until the backend answered; "error" if the vault cannot be read at all */
  state: "loading" | "error" | VaultStatus["state"];
  mode: VaultMode | null;
  error: string | null;
  /** it has been open in this run: there may be a workspace behind the lock screen */
  opened: boolean;
  set: (s: VaultStatus) => void;
}

export const useVault = create<VaultState>((set) => ({
  state: "loading",
  mode: null,
  error: null,
  opened: false,
  set: (s) => set((prev) => ({ state: s.state, mode: s.mode, error: null, opened: prev.opened || s.state === "unlocked" })),
}));

export const getVault = () => useVault.getState();
export const vaultOpen = () => getVault().state === "unlocked";

/** Asks the backend where things stand (opening a Windows-account vault right away). */
export async function refreshVault() {
  try {
    getVault().set(await vaultStatus());
  } catch (e) {
    useVault.setState({ state: "error", error: errMsg(e) });
  }
}

// ── vault-backed lists ──

const loaders = new Map<VaultItemKind, (items: unknown[]) => void>();
const hydrated = new Set<VaultItemKind>();

/**
 * Wires a list to the vault: `apply` receives the stored items once the vault opens;
 * after that, call the returned function with the new list on every change.
 */
export function vaultList(kind: VaultItemKind, apply: (items: unknown[]) => void): (items: unknown[]) => void {
  loaders.set(kind, apply);
  return (items) => {
    if (hydrated.has(kind)) save(kind, items);
  };
}

/** Loads every vault-backed list (call once the vault is unlocked). */
export async function hydrateVaultLists() {
  await Promise.all(
    [...loaders].map(async ([kind, apply]) => {
      try {
        const items = await vaultGetItems(kind);
        // re-loading (after an import): the list's change handler must not write back what was
        // just read — that would be one needless vault write per list
        hydrated.delete(kind);
        apply(items);
        hydrated.add(kind);
        unsavedKinds.delete(kind);
      } catch (e) {
        toast.error(`Could not load ${kind} from the vault`, e);
      }
    }),
  );
}

// Writes go out one at a time per list, newest value wins: a burst of edits (reordering…)
// can never land on disk out of order.
const pending = new Map<VaultItemKind, unknown[]>();
const writing = new Map<VaultItemKind, Promise<void>>();
/** lists whose last change could not be written */
const unsavedKinds = new Set<VaultItemKind>();

function save(kind: VaultItemKind, items: unknown[]) {
  pending.set(kind, items);
  if (writing.has(kind)) return;
  const write = async () => {
    while (pending.has(kind)) {
      const next = pending.get(kind)!;
      pending.delete(kind);
      try {
        await vaultSetItems(kind, next);
        unsavedKinds.delete(kind);
      } catch (e) {
        unsavedKinds.add(kind);
        toast.error(`Could not save ${kind}`, e);
      }
    }
    writing.delete(kind);
  };
  writing.set(kind, write());
}

/** Whether a list holds what the vault has: not before it is loaded, nor while the vault is locked. */
export const listReady = (kind: VaultItemKind) => hydrated.has(kind);

/** After `flushVaultLists`: whether the changes to a list did reach the vault. */
export const listSaved = (kind: VaultItemKind) => !unsavedKinds.has(kind);

const unsaved = new Set<() => unknown>();
/** `save` is called before the lists are flushed, to put in what is still being typed; if it
 * returns a promise, that is waited for. Returns the way to stop that. */
export function beforeFlush(save: () => unknown): () => void {
  unsaved.add(save);
  return () => void unsaved.delete(save);
}

/** Resolves once every change to the lists has been written. */
export async function flushVaultLists() {
  const more = [...unsaved].map((save) => save());
  while (writing.size) await Promise.all(writing.values());
  await Promise.allSettled(more);
}

/** Empties the lists here, without a change to the vault (it has just been locked). */
export function forgetVaultLists() {
  hydrated.clear();
  for (const apply of loaders.values()) apply([]);
}

/** Old builds kept these lists in plain localStorage; drop whatever is left of them. */
export function forgetLegacyStorage() {
  for (const k of ["hiway.bookmarks.v1", "hiway.snippets.v1", "hiway.quickHistory"]) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  }
}
