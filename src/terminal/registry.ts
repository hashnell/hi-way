// Imperative registry of xterm instances, keyed by paneId.
// Instances live outside React so layout changes / remounts never re-create a terminal:
// React components only attach / detach the instance's host <div>.

import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITerminalOptions, Terminal } from "@xterm/xterm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { localTermOpen, onTermExit, termClose, termOpen, termResize, termWrite } from "../api";
import { confirmPaste } from "../dialogs/PasteConfirm";
import { copyText, errMsg, readClipboard, wheelStepper } from "../lib/util";
import { connName, getApp, isProduction, sessionForConn, tabOfPane, useApp } from "../state/app";
import { listPanes } from "../state/layout";
import { getSettings, useSettings } from "../state/settings";
import { toast } from "../state/ui";
import { Highlighter, type Words, compileWords } from "./highlight";
import { isTerminalReply } from "./replies";
import { getTheme } from "./themes";

interface Inst {
  paneId: string;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  highlighter: Highlighter;
  host: HTMLDivElement;
  opened: boolean;
  started: boolean;
  gen: number;
  termId: string | null;
  disposed: boolean;
  lastSent: { cols: number; rows: number } | null;
  resizeTimer: number | null;
  /** Per-pane font zoom (Ctrl+wheel), in px on top of the configured size. Not persisted. */
  fontDelta: number;
  wheel: (ev: WheelEvent) => number;
}

const MIN_FONT = 6;
const MAX_FONT = 48;

const insts = new Map<string, Inst>();
const byTermId = new Map<string, string>();
const earlyExits = new Map<string, number | null>();
let reconnectHandler: ((paneId: string) => void) | null = null;
let writeErrorShownAt = 0;

/** Set by the connection service (avoids an import cycle). */
export function setReconnectHandler(fn: (paneId: string) => void) {
  reconnectHandler = fn;
}

function effectiveOptions(paneId: string): ITerminalOptions {
  const st = getSettings();
  const pane = getApp().panes[paneId];
  const sess = pane ? sessionForConn(pane.connId) : null;
  const t = sess?.term ?? {};
  const base = t.fontSize || st.fontSize;
  const delta = insts.get(paneId)?.fontDelta ?? 0;
  return {
    fontSize: Math.max(MIN_FONT, Math.min(MAX_FONT, base + delta)),
    fontFamily: t.fontFamily || st.fontFamily,
    theme: getTheme(t.theme || st.theme).theme,
    scrollback: t.scrollback || st.scrollback,
    cursorBlink: st.cursorBlink,
  };
}

export function themeBackground(paneId: string): string {
  return (effectiveOptions(paneId).theme?.background as string) ?? "#000";
}

/**
 * Opens a link from terminal output (server-controlled) in the system browser — http(s) only.
 * Used for plain URLs and OSC 8 hyperlinks alike: without a linkHandler, xterm opens OSC 8 links
 * with window.open(), i.e. inside an app-owned popup webview that a server could use to show
 * a convincing fake Hi-Way login page.
 */
function openTerminalLink(ev: MouseEvent, uri: string) {
  ev.preventDefault();
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return; // not a URL
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  // hand over the parsed, normalized form — the exact string that was checked
  openUrl(url.href).catch((e) => toast.error("Could not open link", e));
}

/**
 * Clipboard / snippet text made safe to send as *input*: C0 and C1 control characters are
 * removed, except tab, CR and LF. Above all ESC: clipboard text containing "\x1b[201~" ends the
 * shell's bracketed paste early, and the shell then runs the rest as if typed, Enter included.
 * Any web page can put such text in the clipboard when you copy from it. (xterm.js passes it
 * through as is; this matches xterm's allowPasteControls=false.)
 */
export function sanitizePaste(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

/**
 * Whether `text` may go to these terminals: asks first if one is on a production server or, for
 * the clipboard, if a shell would run its lines at once.
 */
async function mayPaste(targets: string[], text: string, opts: { snippet?: string; run?: boolean } = {}): Promise<boolean> {
  const s = getApp();
  const production = [...new Set(targets.map((id) => s.panes[id].connId).filter((c) => isProduction(s, c)).map(connName))];
  // each shell decides for itself whether it takes a paste as a whole: with broadcast on, all count
  const atOnce = targets.filter((id) => !insts.get(id)?.term.modes.bracketedPasteMode).length;
  const running = opts.run ? targets.length : /[\r\n]/.test(text) ? atOnce : 0;
  if (!production.length && !(running && getSettings().confirmMultilinePaste && opts.snippet == null)) return true;
  return confirmPaste(text, { running, of: targets.length, production, snippet: opts.snippet });
}

/** Pastes clipboard text into a pane: sanitized, and confirmed first where it could do harm. */
async function pasteClipboardText(paneId: string, raw: string) {
  const inst = insts.get(paneId);
  if (!inst) return;
  const text = sanitizePaste(raw);
  if (!text) return;
  const targets = inputTargets(paneId);
  if (!(await mayPaste(targets, text)) || inst.disposed) return;
  pasteEach(targets, text);
  inst.term.focus();
}

/** While set, what xterm sends goes to its own pane only. */
let ownPaneOnly = false;

/** Pastes into each pane by its own terminal, which brackets the text if that pane's shell asked for it. */
function pasteEach(paneIds: string[], text: string) {
  ownPaneOnly = true;
  try {
    for (const id of paneIds) insts.get(id)?.term.paste(text); // calls onData before it returns
  } finally {
    ownPaneOnly = false;
  }
}

function create(paneId: string): Inst {
  const host = document.createElement("div");
  host.className = "term-host";
  const term = new Terminal({
    ...effectiveOptions(paneId),
    allowProposedApi: true,
    convertEol: false,
    macOptionIsMeta: true,
    rightClickSelectsWord: false,
    drawBoldTextInBrightColors: true,
    linkHandler: { activate: openTerminalLink, allowNonHttpProtocols: false },
  });
  const fit = new FitAddon();
  const search = new SearchAddon({ highlightLimit: 2000 });
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new WebLinksAddon(openTerminalLink));
  const inst: Inst = {
    paneId,
    term,
    fit,
    search,
    highlighter: new Highlighter(term),
    host,
    opened: false,
    started: false,
    gen: getApp().panes[paneId]?.gen ?? 0,
    termId: null,
    disposed: false,
    lastSent: null,
    resizeTimer: null,
    fontDelta: 0,
    wheel: wheelStepper(),
  };

  term.onData((d) => (ownPaneOnly || isTerminalReply(d) ? writeTo(paneId, d) : sendInput(paneId, d)));
  term.onBinary((d) => sendInput(paneId, d));
  term.onResize(({ cols, rows }) => {
    getApp().setTermSize(paneId, cols, rows);
    scheduleResize(inst);
  });
  term.onSelectionChange(() => {
    if (getSettings().copyOnSelect && term.hasSelection()) void copyText(term.getSelection());
  });
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== "keydown") return true;
    const pane = getApp().panes[paneId];
    if (!pane || pane.status === "open") return true;
    if (pane.status === "opening") return false;
    // exited / disconnected / error: offer reconnect / reopen
    if (ev.key === "Enter") {
      reconnectHandler?.(paneId);
      return false;
    }
    if ((ev.key === "r" || ev.key === "R") && !ev.ctrlKey && !ev.altKey) {
      const conn = getApp().connections[pane.connId];
      if (conn?.status === "connected") reopen(paneId);
      else reconnectHandler?.(paneId);
      return false;
    }
    return false;
  });
  host.addEventListener("focusin", () => getApp().focusPane(paneId));
  // The browser's own paste (Shift+Insert, Ctrl+V, …) must take the same checked path as ours:
  // xterm would send it unfiltered. Capture phase on the host runs before xterm's listeners.
  host.addEventListener(
    "paste",
    (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void pasteClipboardText(paneId, ev.clipboardData?.getData("text/plain") ?? "");
    },
    { capture: true },
  );
  // Ctrl+wheel over the pane zooms its font. Capture phase so xterm never sees it as a scroll;
  // stopPropagation also keeps it from the app-wide Ctrl+wheel zoom (state/zoom.ts).
  host.addEventListener(
    "wheel",
    (ev) => {
      if (!ev.ctrlKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      const steps = inst.wheel(ev);
      if (steps) zoomFont(paneId, steps);
    },
    { capture: true, passive: false },
  );

  inst.highlighter.set(wordsNow());
  insts.set(paneId, inst);
  return inst;
}

// ── coloured words ──

let words: { key: string; words: Words } | null = null;
/** The word lists from the settings, compiled once for all terminals. */
function wordsNow(): Words {
  const { highlight, highlightRed: red, highlightYellow: yellow, highlightGreen: green } = getSettings();
  const key = JSON.stringify(highlight && [red, yellow, green]);
  if (words?.key !== key) words = { key, words: highlight ? compileWords({ red, yellow, green }) : null };
  return words.words;
}

export function getInst(paneId: string): Inst | undefined {
  return insts.get(paneId);
}

/** Puts the pane's terminal into `container`, and starts its shell if the connection is there. */
export function attach(paneId: string, container: HTMLElement) {
  const inst = insts.get(paneId) ?? create(paneId);
  if (inst.host.parentElement !== container) container.appendChild(inst.host);
  if (!inst.opened) {
    inst.term.open(inst.host);
    inst.opened = true;
  }
  fitNow(inst);
  // a tab of the last time that is not connected yet: the reconnect starts it (see `gen` below)
  const pane = getApp().panes[paneId];
  if (!inst.started && pane && getApp().connections[pane.connId]?.status === "connected") start(inst);
}

export function detach(paneId: string, container: HTMLElement) {
  const inst = insts.get(paneId);
  if (inst && inst.host.parentElement === container) container.removeChild(inst.host);
}

function start(inst: Inst) {
  const pane = getApp().panes[inst.paneId];
  if (!pane) return;
  inst.started = true;
  inst.gen = pane.gen;
  inst.lastSent = null;
  const { cols, rows } = inst.term;
  getApp().setPaneStatus(inst.paneId, "opening");
  const myGen = pane.gen;
  const onData = (bytes: Uint8Array) => {
    if (!inst.disposed) inst.term.write(bytes);
  };
  const local = getApp().connections[pane.connId]?.local;
  (local ? localTermOpen(local.shellId, cols, rows, onData) : termOpen(pane.connId, cols, rows, onData, pane.runStartup))
    .then((termId) => {
      if (inst.disposed || inst.gen !== myGen) {
        termClose(termId).catch(() => {});
        return;
      }
      inst.termId = termId;
      byTermId.set(termId, inst.paneId);
      inst.lastSent = { cols, rows };
      getApp().setPaneStatus(inst.paneId, "open");
      if (earlyExits.has(termId)) {
        const code = earlyExits.get(termId) ?? null;
        earlyExits.delete(termId);
        handleExit(inst.paneId, code);
        return;
      }
      scheduleResize(inst);
      if (isFocusedPane(inst.paneId)) inst.term.focus();
    })
    .catch((e) => {
      if (inst.disposed) return;
      const msg = errMsg(e);
      getApp().setPaneStatus(inst.paneId, "error", msg);
      inst.term.write(`\r\n\x1b[31m✖ Could not open shell: ${msg}\x1b[0m\r\n\x1b[90m[press Enter to retry]\x1b[0m\r\n`);
    });
}

function isFocusedPane(paneId: string) {
  const s = getApp();
  const tab = s.tabs.find((t) => t.id === s.activeTabId);
  return tab?.focusedPaneId === paneId;
}

/** Re-open a shell for this pane on its (current) connection. */
export function reopen(paneId: string) {
  const inst = insts.get(paneId);
  if (!inst) return;
  if (inst.termId) {
    byTermId.delete(inst.termId);
    termClose(inst.termId).catch(() => {});
    inst.termId = null;
  }
  inst.term.write("\r\n\x1b[90m── reopening shell ──\x1b[0m\r\n");
  start(inst);
}

function handleExit(paneId: string, exitStatus: number | null) {
  const inst = insts.get(paneId);
  if (!inst) return;
  if (inst.termId) byTermId.delete(inst.termId);
  inst.termId = null;
  const pane = getApp().panes[paneId];
  if (pane && pane.status !== "disconnected") {
    getApp().setPaneStatus(paneId, "exited", exitStatus == null ? undefined : `exit status ${exitStatus}`);
  }
  const code = exitStatus == null ? "" : ` (exit ${exitStatus})`;
  const hint = pane && getApp().connections[pane.connId]?.local ? "press Enter to start a new shell" : "press Enter to reconnect / R to reopen";
  inst.term.write(`\r\n\x1b[90m[session ended${code} — ${hint}]\x1b[0m\r\n`);
}

export function dispose(paneId: string) {
  const inst = insts.get(paneId);
  if (!inst) return;
  inst.disposed = true;
  if (inst.resizeTimer) clearTimeout(inst.resizeTimer);
  if (inst.termId) {
    byTermId.delete(inst.termId);
    termClose(inst.termId).catch(() => {});
  }
  inst.highlighter.dispose();
  try {
    inst.term.dispose();
  } catch {
    /* ignore */
  }
  inst.host.remove();
  insts.delete(paneId);
}

function fitNow(inst: Inst) {
  if (!inst.opened || !inst.host.isConnected) return;
  const el = inst.host;
  if (el.clientWidth < 10 || el.clientHeight < 10) return; // hidden tab / collapsed
  try {
    inst.fit.fit();
  } catch {
    /* renderer not ready */
  }
  getApp().setTermSize(inst.paneId, inst.term.cols, inst.term.rows);
}

export function fit(paneId: string) {
  const inst = insts.get(paneId);
  if (inst) fitNow(inst);
}

function scheduleResize(inst: Inst) {
  if (inst.resizeTimer) clearTimeout(inst.resizeTimer);
  inst.resizeTimer = window.setTimeout(() => {
    inst.resizeTimer = null;
    const { cols, rows } = inst.term;
    if (!inst.termId || inst.disposed) return;
    if (inst.lastSent && inst.lastSent.cols === cols && inst.lastSent.rows === rows) return;
    inst.lastSent = { cols, rows };
    termResize(inst.termId, cols, rows).catch(() => {});
  }, 90);
}

function writeTo(paneId: string, data: string) {
  const inst = insts.get(paneId);
  const pane = getApp().panes[paneId];
  if (!inst?.termId || pane?.status !== "open") return;
  termWrite(inst.termId, data).catch((e) => {
    const now = Date.now();
    if (now - writeErrorShownAt > 5000) {
      writeErrorShownAt = now;
      toast.error("Write to terminal failed", e);
    }
  });
}

/** Terminals that take the input of a pane: itself, or every open one of its tab in broadcast mode. */
function inputTargets(paneId: string): string[] {
  const tab = tabOfPane(paneId);
  const ids = tab?.broadcast ? listPanes(tab.layout) : [paneId];
  const panes = getApp().panes;
  return ids.filter((id) => panes[id]?.kind === "terminal" && panes[id].status === "open" && insts.get(id)?.termId);
}

/** Sends input from a pane, honoring the tab's broadcast mode. */
export function sendInput(paneId: string, data: string) {
  for (const id of inputTargets(paneId)) writeTo(id, data);
}

export function focusTerm(paneId: string) {
  insts.get(paneId)?.term.focus();
}

export async function copySelection(paneId: string) {
  const inst = insts.get(paneId);
  if (!inst?.term.hasSelection()) return;
  if (!(await copyText(inst.term.getSelection()))) toast.error("Clipboard is not available");
}

export async function pasteInto(paneId: string) {
  const inst = insts.get(paneId);
  if (!inst) return;
  const text = await readClipboard();
  if (text == null) {
    toast.error("Clipboard read is not permitted", "Use the terminal's native paste (Shift+Insert) instead.");
    return;
  }
  await pasteClipboardText(paneId, text);
  inst.term.focus();
}

/**
 * Pastes text into a pane as if from the clipboard (bracketed when the shell asked for it,
 * honoring broadcast mode), optionally pressing Enter afterwards. Asks first on a production
 * server. "closed" if the shell isn't open.
 */
export async function pasteSnippet(paneId: string, s: { name: string; body: string; run: boolean }): Promise<"pasted" | "cancelled" | "closed"> {
  const open = () => !!insts.get(paneId)?.termId && getApp().panes[paneId]?.status === "open";
  if (!open()) return "closed";
  const safe = sanitizePaste(s.body);
  const targets = inputTargets(paneId);
  if (!(await mayPaste(targets, safe, { snippet: s.name, run: s.run }))) return "cancelled";
  if (!open()) return "closed";
  if (safe) pasteEach(targets, safe);
  // Enter outside the paste brackets, so the shell runs it instead of inserting a newline
  if (s.run) for (const id of targets) writeTo(id, "\r");
  return "pasted";
}

export function getSelection(paneId: string): string {
  return insts.get(paneId)?.term.getSelection() ?? "";
}

export function clearTerm(paneId: string) {
  insts.get(paneId)?.term.clear();
}

export function selectAll(paneId: string) {
  insts.get(paneId)?.term.selectAll();
}

export function hasSelection(paneId: string) {
  return !!insts.get(paneId)?.term.hasSelection();
}

/** Changes one pane's font size by `steps` px (clamped), keeping the configured size as the base. */
export function zoomFont(paneId: string, steps: number) {
  const inst = insts.get(paneId);
  if (!inst) return;
  const before = inst.term.options.fontSize;
  inst.fontDelta += steps;
  const size = effectiveOptions(paneId).fontSize!;
  // don't let the delta run away past the clamp, so zooming back responds immediately
  inst.fontDelta -= before === size && steps !== 0 ? steps : 0;
  if (size === before) return;
  inst.term.options.fontSize = size;
  fitNow(inst);
}

function applyOptionsAll() {
  for (const inst of insts.values()) {
    const o = effectiveOptions(inst.paneId);
    const t = inst.term;
    if (t.options.fontSize !== o.fontSize) t.options.fontSize = o.fontSize;
    if (t.options.fontFamily !== o.fontFamily) t.options.fontFamily = o.fontFamily;
    if (t.options.scrollback !== o.scrollback) t.options.scrollback = o.scrollback;
    if (t.options.cursorBlink !== o.cursorBlink) t.options.cursorBlink = o.cursorBlink;
    if (t.options.theme !== o.theme) t.options.theme = o.theme; // draws again, and so colours words again
    fitNow(inst);
  }
}

// ── global wiring (runs once) ──

let wired = false;
export function wireTerminalRegistry() {
  if (wired) return;
  wired = true;

  onTermExit(({ termId, exitStatus }) => {
    const paneId = byTermId.get(termId);
    if (paneId) handleExit(paneId, exitStatus);
    else earlyExits.set(termId, exitStatus);
  }).catch(() => {
    /* not in tauri / backend missing */
  });

  // dispose instances whose pane disappeared; restart on reconnect (gen bump)
  useApp.subscribe((s, prev) => {
    if (s.panes === prev.panes) {
      if (s.sessions !== prev.sessions) applyOptionsAll();
      return;
    }
    for (const id of insts.keys()) {
      const p = s.panes[id];
      if (!p) dispose(id);
      else if (p.status === "disconnected" && prev.panes[id]?.status !== "disconnected") {
        const inst = insts.get(id)!;
        if (inst.termId) byTermId.delete(inst.termId);
        inst.termId = null;
        inst.term.write(
          `\r\n\x1b[31m[disconnected${p.message ? `: ${p.message}` : ""} — press Enter to reconnect]\x1b[0m\r\n`,
        );
      } else if (p.gen !== insts.get(id)!.gen) {
        const inst = insts.get(id)!;
        if (inst.termId) {
          byTermId.delete(inst.termId);
          termClose(inst.termId).catch(() => {});
          inst.termId = null;
        }
        if (inst.started) inst.term.write("\r\n\x1b[33m── reconnected ──\x1b[0m\r\n");
        if (inst.opened) start(inst);
        else inst.started = false;
      }
    }
    if (s.sessions !== prev.sessions) applyOptionsAll();
  });

  useSettings.subscribe((s, prev) => {
    if (
      s.fontFamily !== prev.fontFamily ||
      s.fontSize !== prev.fontSize ||
      s.theme !== prev.theme ||
      s.scrollback !== prev.scrollback ||
      s.cursorBlink !== prev.cursorBlink
    )
      applyOptionsAll();
    for (const inst of insts.values()) inst.highlighter.set(wordsNow());
  });

  window.addEventListener("beforeunload", () => {
    for (const inst of insts.values()) if (inst.termId) termClose(inst.termId).catch(() => {});
  });
}
