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
}

// ── Modals ──

export interface ModalEntry {
  id: string;
  render: (close: () => void) => ReactNode;
  /** called when dismissed via Escape / backdrop */
  onDismiss?: () => void;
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

export const useUi = create<UiState>((set, get) => ({
  toasts: [],
  modals: [],
  menu: null,
  pushToast: (t, ttl) => {
    const id = t.id ?? uuid();
    set((s) => ({ toasts: [...s.toasts.filter((x) => x.id !== id), { ...t, id }].slice(-6) }));
    const life = ttl ?? (t.kind === "error" ? 8000 : t.kind === "progress" ? 0 : 3500);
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

export const openModal = (render: (close: () => void) => ReactNode, onDismiss?: () => void, overLock?: boolean) =>
  useUi.getState().openModal({ render, onDismiss, overLock });

export const showMenu = (e: { clientX: number; clientY: number; preventDefault?: () => void }, items: MenuItem[]) => {
  e.preventDefault?.();
  useUi.getState().showMenu(e.clientX, e.clientY, items);
};

export const anyModalOpen = () => useUi.getState().modals.length > 0;
