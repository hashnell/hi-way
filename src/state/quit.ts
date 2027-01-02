// App-level guards: confirm before the window closes; keep the webview's print shortcut and its
// browser right-click menu out of the way.
import { confirmDialog } from "../dialogs/Modal";
import { isTauri } from "../lib/util";
import { getApp } from "./app";
import { getSettings } from "./settings";
import { flushVaultLists } from "./vault";

let asking = false;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Live SSH connections, and local shells (PowerShell, cmd…) still running in a pane. */
function liveWork() {
  const s = getApp();
  const conns = Object.values(s.connections);
  const ssh = conns.filter((c) => !c.local && c.status === "connected").length;
  const local = Object.values(s.panes).filter(
    (p) => p.kind === "terminal" && p.status === "open" && !!s.connections[p.connId]?.local,
  ).length;
  return { ssh, local };
}

/**
 * Whether the window may close: asks only when the "confirm before closing" setting is on and
 * something live would be cut off.
 */
async function mayQuit(): Promise<boolean> {
  if (!getSettings().confirmOnClose) return true;
  const { ssh, local } = liveWork();
  if (ssh === 0 && local === 0) return true;
  const what = [ssh > 0 && plural(ssh, "SSH connection"), local > 0 && plural(local, "local shell")].filter(Boolean).join(" and ");
  return confirmDialog({
    title: "Quit Hi-Way?",
    message: `${what} will be closed.`,
    confirmLabel: "Quit",
    danger: true,
    overLock: true,
  });
}

/** Saves what is still being typed (a note), without letting that keep the window open. */
const saveAll = () => Promise.race([flushVaultLists(), new Promise((r) => setTimeout(r, 3000))]);

/** The page can show a dialog: React is mounted (it is not after a crash). */
const uiAlive = () => !!document.querySelector(".app");

let wired = false;
export function wireQuitGuards() {
  if (wired) return;
  wired = true;

  if (isTauri()) {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow().onCloseRequested(async (e) => {
        // Tauri destroys the window after this handler unless we prevent it
        e.preventDefault();
        const quit = () => getCurrentWindow().destroy();
        // without a working UI the question could never be answered and the window never closed
        if (!uiAlive()) return void (await quit());
        if (asking) {
          // ✕ again while asking: if the question is not on screen after all, just close
          if (!document.querySelector(".modal")) await quit();
          return;
        }
        asking = true;
        try {
          if (await mayQuit()) {
            await saveAll();
            await quit();
          }
        } catch {
          await quit();
        } finally {
          asking = false;
        }
      }),
    );
  }

  // Ctrl+P / Ctrl+Shift+P open the webview's print dialog. Only the default action is cancelled:
  // the key still reaches the terminal, where Ctrl+P is the shell's "previous command".
  // (The desktop build also switches off all browser shortcuts natively — lib.rs; this covers
  // the plain-browser dev mode.)
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.code === "KeyP") e.preventDefault();
    },
    { capture: true },
  );

  // No browser right-click menu (Back, Reload, Print, Inspect…) where the app shows none of its
  // own. Text fields keep it for Cut / Copy / Paste. Bubble phase: the app's own menus run first.
  window.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement | null;
    const editable = t?.closest("input, textarea, [contenteditable=''], [contenteditable='true']") && !t.closest(".xterm");
    if (!editable) e.preventDefault();
  });
}
