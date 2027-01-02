import type { ReactNode } from "react";
import { create } from "zustand";
import { errMsg, uuid } from "../lib/util";

// ── Toasts ──

export type ToastKind = "info" | "success" | "error" | "warn" | "progress";

export interface Toast {
  id: string;
  kind: ToastKind;
  text: string;
  detail?: string;
  /** buttons; a toast with any stays until it is clicked away */
  actions?: { label: string; onClick: () => void }[];
}

// ── Modals ──

export interface ModalEntry {
  id: string;
  render: (close: () => void) => ReactNode;
  /** called when dismissed via Escape / backdrop */
  onDismiss?: () => void;
  /** a click next to it closes it: for what has nothing to lose */
  clickAway?: boolean;
  /** belongs to the lock screen: shown while the vault is locked, when all others are hidden */
  overLock?: boolean;
}

// ── Context menu ──

export interface MenuItem {
  label?: string;
  shortcut?: string;
  onClick?: () => void;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  separator?: boolean;
  /** non-clickable section heading */
  header?: boolean;
}

interface UiState {
  toasts: Toast[];
  modals: ModalEntry[];
  menu: { x: number; y: number; items: MenuItem[] } | null;
  pushToast: (t: Omit<Toast, "id"> & { id?: string }, ttl?: number) => string;
  dismissToast: (id: string) => void;
  openModal: (m: Omit<ModalEntry, "id">) => string;
  closeModal: (id: string) => void;
  showMenu: (x: number, y: number, items: MenuItem[]) => void;
  hideMenu: () => void;
}

/** At most 6 toasts: the oldest go first, those that wait for an answer last. */
function trimToasts(list: Toast[]): Toast[] {
  const extra = list.length - 6;
  const drop = new Set([...list.filter((t) => !t.actions), ...list.filter((t) => t.actions)].slice(0, Math.max(0, extra)));
  return list.filter((t) => !drop.has(t));
}

export const useUi = create<UiState>((set, get) => ({
  toasts: [],
  modals: [],
  menu: null,
  pushToast: (t, ttl) => {
    const id = t.id ?? uuid();
    set((s) => ({ toasts: trimToasts([...s.toasts.filter((x) => x.id !== id), { ...t, id }]) }));
    const life = ttl ?? (t.actions ? 0 : t.kind === "error" ? 8000 : t.kind === "progress" ? 0 : 3500);
    if (life > 0) setTimeout(() => get().dismissToast(id), life);
    return id;
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  openModal: (m) => {
    const id = uuid();
    set((s) => ({ modals: [...s.modals, { ...m, id }], menu: null }));
    return id;
  },
  closeModal: (id) => set((s) => ({ modals: s.modals.filter((m) => m.id !== id) })),
  showMenu: (x, y, items) => set({ menu: { x, y, items } }),
  hideMenu: () => set({ menu: null }),
}));

export const toast = {
  info: (text: string, detail?: string) => useUi.getState().pushToast({ kind: "info", text, detail }),
  success: (text: string, detail?: string) => useUi.getState().pushToast({ kind: "success", text, detail }),
  warn: (text: string, detail?: string) => useUi.getState().pushToast({ kind: "warn", text, detail }),
  error: (text: string, e?: unknown) =>
    useUi.getState().pushToast({ kind: "error", text, detail: e === undefined ? undefined : errMsg(e) }),
  progress: (text: string) => useUi.getState().pushToast({ kind: "progress", text }),
  dismiss: (id: string) => useUi.getState().dismissToast(id),
};

export const openModal = (
  render: (close: () => void) => ReactNode,
  onDismiss?: () => void,
  opts: Pick<ModalEntry, "clickAway" | "overLock"> = {},
) => useUi.getState().openModal({ render, onDismiss, ...opts });

export const showMenu = (e: { clientX: number; clientY: number; preventDefault?: () => void }, items: MenuItem[]) => {
  e.preventDefault?.();
  useUi.getState().showMenu(e.clientX, e.clientY, items);
};

// ── Escape ──

const escapes: (() => void)[] = [];
/** Escape runs `fn` instead of closing the dialog: for something smaller that is open in it. Returns the way to stop that. */
export function onEscape(fn: () => void): () => void {
  escapes.push(fn);
  return () => void escapes.splice(escapes.indexOf(fn), 1);
}
/** Runs the latest of them; false if there is none. */
export function runEscape(): boolean {
  const fn = escapes[escapes.length - 1];
  fn?.();
  return !!fn;
}

export const anyModalOpen = () => useUi.getState().modals.length > 0;
