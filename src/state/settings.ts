import { create } from "zustand";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { THEMES } from "../terminal/themes";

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
  /** lock after this many minutes without use (0 = never); works with a master password only */
  autoLockMinutes: number;
  /** SFTP: files / folders copied at once, all panes together */
  maxTransfers: number;
  cursorBlink: boolean;
  /** connect again by itself after a network drop or the PC's sleep */
  autoReconnect: boolean;
  /** open the tabs of the last time again at the next start */
  restoreTabs: boolean;
  /** ask GitHub once a day whether there is a newer Hi-Way */
  checkUpdates: boolean;
  /** full path of the program files are edited with; "" = Notepad */
  editorPath: string;
  /** colour these words in terminal output; each list separated by commas */
  highlight: boolean;
  highlightRed: string;
  highlightYellow: string;
  highlightGreen: string;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  /** the notes at the bottom of the sidebar */
  notesCollapsed: boolean;
  notesHeight: number;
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
  autoLockMinutes: 0,
  maxTransfers: 5,
  cursorBlink: true,
  autoReconnect: true,
  restoreTabs: true,
  checkUpdates: true,
  editorPath: "",
  highlight: true,
  highlightRed: "error, errors, failed, failure, failures, fail, fatal, critical, panic, exception, denied, refused, unreachable, timed out",
  highlightYellow: "warning, warnings, warn, deprecated, timeout, skipped",
  highlightGreen: "success, successful, successfully, succeeded, ok, passed, completed",
  sidebarCollapsed: false,
  sidebarWidth: 250,
  notesCollapsed: false,
  notesHeight: 300,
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

/** The settings values alone (no store methods), as saved and exported. */
export function settingsData(s: SettingsStore = useSettings.getState()): Settings {
  const { set: _s, reset: _r, ...data } = s;
  return data;
}

/**
 * Settings that belong to this PC. They are not put into a backup and, above all, not taken from
 * one: a file from someone else must not choose which program Hi-Way starts.
 */
const THIS_PC: readonly (keyof Settings)[] = ["editorPath"];

/** The settings for a backup file. */
export function exportableSettings(): Partial<Settings> {
  const data: Partial<Settings> = settingsData();
  for (const k of THIS_PC) delete data[k];
  return data;
}

export const MAX_AUTO_LOCK = 1440; // a day
export const MAX_TRANSFERS = 20;
export const MIN_NOTES_HEIGHT = 120;
export const MAX_NOTES_HEIGHT = 1200;

const LIMITS: Partial<Record<keyof Settings, [number, number]>> = {
  autoLockMinutes: [0, MAX_AUTO_LOCK],
  maxTransfers: [1, MAX_TRANSFERS],
  fontSize: [8, 32],
  scrollback: [0, 200000],
  sidebarWidth: [180, 480],
  notesHeight: [MIN_NOTES_HEIGHT, MAX_NOTES_HEIGHT],
  uiZoom: [0.5, 2],
};
const WHOLE: readonly (keyof Settings)[] = ["autoLockMinutes", "maxTransfers"];
const CHOICES: Partial<Record<keyof Settings, readonly string[]>> = {
  uiMode: ["dark", "light"],
  rightClick: ["menu", "paste"],
};

const MAX_FONT_FAMILY = 300;
export const MAX_WORD_LIST = 4000;
const WORD_LISTS: readonly (keyof Settings)[] = ["highlightRed", "highlightYellow", "highlightGreen"];

/**
 * A prefix key the keybindings can use: a key with Ctrl, Alt or Meta held (a plain letter
 * would swallow that letter in every terminal), or a function key on its own.
 */
export function usablePrefixKey(s: string): boolean {
  const c = parseCombo(s);
  if (!c.key) return false;
  return c.ctrl || c.alt || c.meta || /^f([1-9]|1[0-9]|2[0-4])$/.test(c.key);
}

/**
 * Settings from a backup file, checked: only known keys whose value has the right type (and
 * range / choice) are taken; anything else is left out (and keeps its current value).
 */
export function importableSettings(raw: Record<string, unknown>): Partial<Settings> {
  const patch: Partial<Settings> = {};
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    if (THIS_PC.includes(key) || !Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const v = raw[key];
    if (typeof v !== typeof DEFAULT_SETTINGS[key]) continue;
    if (typeof v === "number") {
      const lim = LIMITS[key];
      if (!Number.isFinite(v) || (lim && (v < lim[0] || v > lim[1]))) continue;
      if (WHOLE.includes(key) && !Number.isInteger(v)) continue;
    }
    if (typeof v === "string" && CHOICES[key] && !CHOICES[key]!.includes(v)) continue;
    if (key === "theme" && !THEMES.some((t) => t.key === v)) continue;
    if (key === "prefixKey" && !usablePrefixKey(v as string)) continue;
    if (key === "fontFamily" && (!(v as string).trim() || (v as string).length > MAX_FONT_FAMILY)) continue;
    if (WORD_LISTS.includes(key) && (v as string).length > MAX_WORD_LIST) continue;
    (patch as Record<string, unknown>)[key] = v;
  }
  return patch;
}

/** The imported settings that differ from the current ones. */
export function changedSettings(raw: Record<string, unknown>): Partial<Settings> {
  const cur = settingsData();
  const patch = importableSettings(raw);
  for (const k of Object.keys(patch) as (keyof Settings)[]) if (patch[k] === cur[k]) delete patch[k];
  return patch;
}

/** Applies the checked settings from a backup file. Returns how many were taken. */
export function applyImportedSettings(raw: Record<string, unknown>): number {
  const patch = importableSettings(raw);
  useSettings.getState().set(patch);
  return Object.keys(patch).length;
}

useSettings.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(settingsData(s)));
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
