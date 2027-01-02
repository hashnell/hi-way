// Global keyboard handling: tmux-style prefix + direct shortcuts.
// Registered on window in the capture phase so consumed keys never reach xterm.
import { showKeyHelp } from "../dialogs/KeyHelp";
import { openSnippetManager } from "../dialogs/SnippetDialogs";
import { openNote } from "../notes/NoteEditor";
import { copySelection, focusTerm, pasteInto, sendInput } from "../terminal/registry";
import { closePaneAction, closeTabAction, renameTabAction, toggleBroadcastAction } from "./actions";
import { getActiveTab, getApp, getFocusedPane } from "./app";
import { duplicateTab, openSftp } from "./connect";
import { lockNow } from "./lock";
import { comboLiteral, getSettings, matchCombo, parseCombo } from "./settings";
import { anyModalOpen, runEscape, useUi } from "./ui";
import { vaultOpen } from "./vault";
import { handleZoomKey } from "./zoom";

const MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "OS"]);

function consume(e: KeyboardEvent) {
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
}

function isEditableTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.classList.contains("xterm-helper-textarea")) return false;
  return t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT";
}

function openSearch() {
  const p = getFocusedPane();
  if (p?.kind === "terminal") getApp().setSearchOpen(p.id, true);
}

function splitFocused(dir: "row" | "col") {
  const p = getFocusedPane();
  if (!p) return;
  const c = getApp().connections[p.connId];
  if (!c || c.status !== "connected") return;
  getApp().splitFocused(dir, "terminal");
}

/** Runs a tmux-style command (key pressed after the prefix). Returns false if unknown. */
export function runPrefixCommand(key: string): boolean {
  const app = getApp();
  switch (key) {
    case "%":
      splitFocused("row");
      return true;
    case '"':
      splitFocused("col");
      return true;
    case "ArrowLeft":
      app.focusDirection("left");
      return true;
    case "ArrowRight":
      app.focusDirection("right");
      return true;
    case "ArrowUp":
      app.focusDirection("up");
      return true;
    case "ArrowDown":
      app.focusDirection("down");
      return true;
    case "o":
      app.focusNextPane(1);
      return true;
    case ";":
      app.focusNextPane(-1);
      return true;
    case "{":
      app.swapWithNext(-1);
      return true;
    case "}":
      app.swapWithNext(1);
      return true;
    case "x":
      void closePaneAction();
      return true;
    case "&":
      void closeTabAction();
      return true;
    case "z":
      app.toggleZoom();
      return true;
    case "c":
      duplicateTab();
      return true;
    case "n":
      app.cycleTab(1);
      return true;
    case "p":
      app.cycleTab(-1);
      return true;
    case ",":
      void renameTabAction();
      return true;
    case "s":
      void toggleBroadcastAction();
      return true;
    case "f":
      openSftp();
      return true;
    case "[":
    case "/":
      openSearch();
      return true;
    case "?":
      showKeyHelp();
      return true;
    default:
      if (/^[0-9]$/.test(key)) {
        app.selectTabIndex(key === "0" ? 9 : Number(key) - 1);
        return true;
      }
      return false;
  }
}

function handleDirect(e: KeyboardEvent): boolean {
  const app = getApp();
  const k = e.key;
  const ctrlShift = e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
  if (e.ctrlKey && !e.altKey && k === "Tab") {
    app.cycleTab(e.shiftKey ? -1 : 1);
    return true;
  }
  if (ctrlShift) {
    switch (e.code) {
      case "KeyT":
        duplicateTab();
        return true;
      case "KeyW":
        void closePaneAction();
        return true;
      case "KeyF":
        openSearch();
        return true;
      case "KeyC": {
        const p = getFocusedPane();
        if (p?.kind === "terminal") void copySelection(p.id);
        return true;
      }
      case "KeyV": {
        const p = getFocusedPane();
        if (p?.kind === "terminal") void pasteInto(p.id);
        return true;
      }
      case "KeyZ":
        app.toggleZoom();
        return true;
      case "KeyS":
        openSnippetManager();
        return true;
      case "KeyN":
        openNote(null);
        return true;
    }
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    const map: Record<string, "left" | "right" | "up" | "down"> = {
      ArrowLeft: "left",
      ArrowRight: "right",
      ArrowUp: "up",
      ArrowDown: "down",
    };
    // in an SFTP file list Alt+Up / Left / Right are its own (parent folder, back, forward),
    // as in a browser; Alt+Down still moves the focus, and the prefix + arrows always do
    if (map[k] && k !== "ArrowDown" && e.target instanceof Element && e.target.closest("[data-file-list]")) return false;
    if (map[k]) {
      app.focusDirection(map[k]);
      return true;
    }
  }
  return false;
}

function onKeyDown(e: KeyboardEvent) {
  if (e.isComposing) return;
  // app zoom works everywhere, like in a browser: unlock screen, dialogs, text fields
  if (!getApp().prefixActive && !matchCombo(e, parseCombo(getSettings().prefixKey)) && handleZoomKey(e)) {
    consume(e);
    return;
  }
  if (!vaultOpen()) {
    // the unlock screen: no app shortcuts, only Escape for its own questions
    const ui = useUi.getState();
    const own = ui.modals.filter((m) => m.overLock).pop();
    if (own && e.key === "Escape") {
      consume(e);
      own.onDismiss?.();
      ui.closeModal(own.id);
    }
    return;
  }
  // like the zoom keys, locking works everywhere
  if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === "KeyL") {
    consume(e);
    void lockNow();
    return;
  }
  // a menu (also one opened from a dialog, e.g. a picker) closes before the dialog under it
  if (useUi.getState().menu && e.key === "Escape") {
    consume(e);
    useUi.getState().hideMenu();
    return;
  }
  if (anyModalOpen()) {
    if (e.key === "Escape") {
      const ui = useUi.getState();
      const top = ui.modals[ui.modals.length - 1];
      if (top) {
        consume(e);
        if (runEscape()) return;
        top.onDismiss?.();
        ui.closeModal(top.id);
      }
    }
    return;
  }
  const app = getApp();
  const prefix = parseCombo(getSettings().prefixKey);

  if (app.prefixActive) {
    if (MODIFIERS.has(e.key)) return; // wait for the real key (e.g. Shift for %)
    consume(e);
    app.setPrefix(false);
    if (matchCombo(e, prefix)) {
      // prefix twice → send the literal prefix byte to the terminal
      const p = getFocusedPane();
      const lit = comboLiteral(prefix);
      if (p?.kind === "terminal" && lit) sendInput(p.id, lit);
      return;
    }
    if (e.key === "Escape") return;
    runPrefixCommand(e.key);
    refocus();
    return;
  }

  const editable = isEditableTarget(e.target);
  if (!editable && matchCombo(e, prefix)) {
    consume(e);
    app.setPrefix(true);
    return;
  }
  if (editable && !(e.ctrlKey && e.key === "Tab")) return;
  if (handleDirect(e)) {
    consume(e);
    refocus();
  }
}

/** After a layout/tab change put keyboard focus back into the focused terminal. */
function refocus() {
  requestAnimationFrame(() => {
    if (anyModalOpen()) return;
    const tab = getActiveTab();
    if (!tab) return;
    const p = getApp().panes[tab.focusedPaneId];
    if (p?.kind === "terminal" && !getApp().searchOpen[p.id]) focusTerm(p.id);
  });
}

let installed = false;
export function installKeybindings() {
  if (installed) return;
  installed = true;
  window.addEventListener("keydown", onKeyDown, true);
  // clicking anywhere cancels a pending prefix
  window.addEventListener("mousedown", () => getApp().prefixActive && getApp().setPrefix(false), true);
}
