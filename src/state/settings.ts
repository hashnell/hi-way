import { create } from "zustand";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export interface Settings {
  uiMode: "dark" | "light";
  theme: string; // terminal theme key
  fontFamily: string;
  fontSize: number;
  scrollback: number;
  copyOnSelect: boolean;
  rightClick: "menu" | "paste";
  prefixKey: string; // e.g. "Ctrl+B"
  confirmOnClose: boolean;
  /** ask before pasting text with line breaks into a shell that would run each line at once */
  confirmMultilinePaste: boolean;
  cursorBlink: boolean;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  /** whole-app zoom factor (1 = 100%), one of ZOOM_LEVELS in state/zoom.ts */
  uiZoom: number;
}

export const DEFAULT_FONT =
  '"Cascadia Mono", "Cascadia Code", "JetBrains Mono", Consolas, "DejaVu Sans Mono", "Menlo", monospace';

export const DEFAULT_SETTINGS: Settings = {
  uiMode: "dark",
  theme: "hiway-dark",
  fontFamily: DEFAULT_FONT,
  fontSize: 14,
  scrollback: 10000,
  copyOnSelect: false,
  rightClick: "menu",
  prefixKey: "Ctrl+B",
  confirmOnClose: true,
  confirmMultilinePaste: true,
  cursorBlink: true,
  sidebarCollapsed: false,
  sidebarWidth: 250,
  uiZoom: 1,
};

const KEY = "hiway.settings.v1";

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_SETTINGS };
}

interface SettingsStore extends Settings {
  set: (patch: Partial<Settings>) => void;
  reset: () => void;
}

export const useSettings = create<SettingsStore>((set) => ({
  ...load(),
  set: (patch) => set(patch),
  reset: () => set({ ...DEFAULT_SETTINGS }),
}));

useSettings.subscribe((s) => {
  const { set: _s, reset: _r, ...data } = s;
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch {
    /* ignore */
  }
});

export const getSettings = () => useSettings.getState();

// ── prefix key parsing ──

export interface KeyCombo {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string; // lower-case key, e.g. "b", "a", "space"
}

export function parseCombo(s: string): KeyCombo {
  const parts = s.split("+").map((p) => p.trim()).filter(Boolean);
  const c: KeyCombo = { ctrl: false, alt: false, shift: false, meta: false, key: "" };
  for (const p of parts) {
    const l = p.toLowerCase();
    if (l === "ctrl" || l === "control") c.ctrl = true;
    else if (l === "alt" || l === "option") c.alt = true;
    else if (l === "shift") c.shift = true;
    else if (l === "meta" || l === "cmd" || l === "win") c.meta = true;
    else c.key = l;
  }
  return c;
}

export function eventKeyName(e: KeyboardEvent | ReactKeyboardEvent): string {
  if (e.key === " ") return "space";
  return e.key.toLowerCase();
}

export function matchCombo(e: KeyboardEvent, c: KeyCombo): boolean {
  if (!c.key) return false;
  if (e.ctrlKey !== c.ctrl || e.altKey !== c.alt || e.metaKey !== c.meta) return false;
  if (c.shift && !e.shiftKey) return false;
  // for letters / digits an extra Shift makes it a different shortcut (e.g. Ctrl+Shift+B ≠ Ctrl+B);
  // symbol keys often need Shift to be typed at all, so stay lenient there
  if (!c.shift && e.shiftKey && /^[a-z0-9]$/.test(c.key)) return false;
  const k = eventKeyName(e);
  if (k === c.key) return true;
  // layout-independent fallback (e.g. non-latin keyboards)
  if (c.key.length === 1 && /[a-z]/.test(c.key) && e.code === `Key${c.key.toUpperCase()}`) return true;
  return false;
}

export function comboFromEvent(e: KeyboardEvent | ReactKeyboardEvent): string | null {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  let k = e.key === " " ? "Space" : e.key;
  if (e.code.startsWith("Key")) k = e.code.slice(3);
  parts.push(k.length === 1 ? k.toUpperCase() : k);
  return parts.join("+");
}

/** Bytes to send when the prefix is pressed twice (tmux send-prefix). */
export function comboLiteral(c: KeyCombo): string {
  if (c.ctrl && c.key.length === 1) {
    const ch = c.key.toUpperCase().charCodeAt(0);
    if (ch >= 64 && ch <= 95) return String.fromCharCode(ch - 64);
  }
  if (c.ctrl && c.key === "space") return "\x00";
  if (c.key.length === 1) return c.key;
  return "";
}
