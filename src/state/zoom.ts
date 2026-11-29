// App-wide zoom, like Ctrl+Plus / Ctrl+Minus in a browser: scales the whole UI, terminals included.
// It uses the webview's native zoom rather than CSS `zoom`: xterm then sees an ordinary
// devicePixelRatio change and stays sharp with correct mouse hit-testing, and pixel maths elsewhere
// (e.g. SFTP drag & drop: physical position / devicePixelRatio) keeps working unchanged.
import { isTauri, wheelStepper } from "../lib/util";
import { getSettings, useSettings } from "./settings";

/** Same stops as Chrome, trimmed to what the layout can take. */
export const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/** Nearest level, so a hand-edited or stale stored value still lands on a stop. */
function snap(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return ZOOM_LEVELS.reduce((best, l) => (Math.abs(l - z) < Math.abs(best - z) ? l : best), 1);
}

export function setZoom(z: number) {
  useSettings.getState().set({ uiZoom: snap(z) });
}

/** One stop in (+1) or out (-1). */
export function stepZoom(dir: number) {
  const i = ZOOM_LEVELS.indexOf(snap(getSettings().uiZoom));
  setZoom(ZOOM_LEVELS[Math.max(0, Math.min(ZOOM_LEVELS.length - 1, i + Math.sign(dir)))]);
}

export function resetZoom() {
  setZoom(1);
}

/**
 * Ctrl+= / Ctrl++ zoom in, Ctrl+- zoom out, Ctrl+0 back to 100%. Returns true if it handled the key.
 * Ctrl+Shift+- (Ctrl+_, readline undo) and AltGr combos (Ctrl+Alt on Windows) are left alone.
 */
export function handleZoomKey(e: KeyboardEvent): boolean {
  if (!e.ctrlKey || e.altKey || e.metaKey) return false;
  if (e.key === "=" || e.key === "+") stepZoom(1);
  else if (e.key === "-" && !e.shiftKey) stepZoom(-1);
  else if (e.key === "0" && !e.shiftKey) resetZoom();
  else return false;
  return true;
}

function apply(z: number) {
  if (isTauri()) {
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) => getCurrentWebview().setZoom(z))
      .catch(() => {});
  } else {
    // plain-browser dev mode (mock backend): no webview API, CSS zoom is close enough
    document.documentElement.style.zoom = z === 1 ? "" : String(z);
  }
}

const zoomWheel = wheelStepper();

let wired = false;
export function wireZoom() {
  if (wired) return;
  wired = true;
  apply(snap(getSettings().uiZoom));
  useSettings.subscribe((s, prev) => {
    if (s.uiZoom !== prev.uiZoom) apply(snap(s.uiZoom));
  });
  // Ctrl+wheel anywhere outside a terminal (terminal panes stop it: there it sizes the pane's font)
  window.addEventListener(
    "wheel",
    (ev) => {
      if (!ev.ctrlKey || ev.defaultPrevented) return;
      ev.preventDefault();
      const steps = zoomWheel(ev);
      if (steps) stepZoom(steps);
    },
    { passive: false },
  );
}
