// Locking a running Hi-Way: "Lock now" and the automatic lock after some minutes without use.
// The vault is closed (the backend wipes what it had decrypted) and the lock screen covers the
// window. Connections, shells and transfers go on behind it.
import { vaultLock } from "../api";
import { getApp } from "./app";
import { getSettings } from "./settings";
import { anyModalOpen, toast, useUi } from "./ui";
import { flushVaultLists, forgetVaultLists, getVault, useVault, vaultOpen } from "./vault";

let locking = false;
/** what had the keyboard when the window was locked */
let focusBefore: HTMLElement | null = null;

export async function lockNow() {
  if (locking || !vaultOpen()) return;
  if (getVault().mode !== "password") {
    toast.info("Set a master password first", "Settings → Security. Without one the vault opens by itself, so a lock would protect nothing.");
    return;
  }
  locking = true;
  try {
    await flushVaultLists();
    const status = await vaultLock();
    forgetVaultLists();
    useUi.getState().hideMenu();
    getApp().setPrefix(false);
    focusBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusBefore?.blur();
    getVault().set(status);
  } catch (e) {
    toast.error("Could not lock Hi-Way", e);
  } finally {
    locking = false;
    // after a failure too: the next attempt is due after the full time, not at every key press
    lastUse = Date.now();
  }
}

// ── automatic lock ──

let lastUse = Date.now();
const mouse = { x: NaN, y: NaN };

/** Whether the time without use is over. (Date.now, not a timer: it goes on while the PC sleeps.) */
function due(): boolean {
  const minutes = getSettings().autoLockMinutes;
  if (!(minutes > 0) || !vaultOpen() || getVault().mode !== "password") return false;
  const idle = Date.now() - lastUse;
  if (idle < 0) lastUse = Date.now(); // the clock was set back
  return idle >= minutes * 60_000;
}

function onUse(e: Event) {
  if (e instanceof MouseEvent && e.type === "mousemove") {
    // browsers also send this when something moves under a mouse that lies still
    if (e.screenX === mouse.x && e.screenY === mouse.y) return;
    mouse.x = e.screenX;
    mouse.y = e.screenY;
  }
  if (due()) {
    // back after a sleep, before the timer below noticed: this key or click must not get through
    e.preventDefault();
    e.stopImmediatePropagation();
    void lockNow();
    return;
  }
  lastUse = Date.now();
}

let wired = false;
/** Call before anything else listens for keys on the window. */
export function wireAutoLock() {
  if (wired) return;
  wired = true;
  for (const type of ["keydown", "mousedown", "mousemove", "wheel", "touchstart"])
    window.addEventListener(type, onUse, { capture: true, passive: false });
  window.setInterval(() => due() && void lockNow(), 2000);

  useVault.subscribe((s, prev) => {
    if (s.state !== "unlocked" || prev.state === "unlocked") return;
    lastUse = Date.now();
    const back = focusBefore;
    focusBefore = null;
    // Give the keyboard back once the workspace is there again: to where it was, or to a dialog
    // that has come up meanwhile, since what is typed must not land behind it.
    requestAnimationFrame(() => {
      const modals = document.querySelectorAll<HTMLElement>(".modal");
      const top = anyModalOpen() ? modals[modals.length - 1] : null;
      if (top && !(back && top.contains(back))) top.focus();
      else if (back?.isConnected) back.focus();
    });
  });
}
