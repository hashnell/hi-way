// Local shells (PowerShell, Command Prompt, …) on this PC, opened as ordinary terminal tabs.
// Each local tab gets a pseudo-connection ("local:<uuid>") so tabs, splits, zoom, broadcast and
// reopen-on-Enter work exactly like SSH; SFTP / port forwarding / disconnect don't apply to it.

import { type LocalShell, localShells } from "../api";
import { uuid } from "../lib/util";
import { type ConnState, getApp, useApp } from "./app";
import { toast } from "./ui";

let shellsPromise: Promise<LocalShell[]> | null = null;

/** Shells detected on this PC, best first (PowerShell 7, Windows PowerShell, Command Prompt). */
export function getLocalShells(): Promise<LocalShell[]> {
  shellsPromise ??= localShells().catch(() => {
    shellsPromise = null;
    return [];
  });
  return shellsPromise;
}

export const isLocalConn = (c: ConnState | null | undefined) => !!c?.local;

/** Opens a new tab with a local shell (default: the first detected, i.e. PowerShell). */
export async function openLocalShell(shellId?: string) {
  const shells = await getLocalShells();
  const sh = shellId ? shells.find((s) => s.id === shellId) : shells[0];
  if (!sh) {
    toast.error(shellId ? "That shell is not available on this computer" : "No local shell found");
    return;
  }
  const connId = `local:${uuid()}`;
  getApp().addConnection({ connId, label: sh.name, sessionId: null, profile: null, local: { shellId: sh.id } });
  getApp().openTab({ connId, kind: "terminal", title: sh.name });
}

let wired = false;
/** Drops a local pseudo-connection once its last pane is closed. */
export function wireLocalShells() {
  if (wired) return;
  wired = true;
  useApp.subscribe((s, prev) => {
    if (s.panes === prev.panes) return;
    const used = new Set(Object.values(s.panes).map((p) => p.connId));
    for (const c of Object.values(s.connections)) {
      if (c.local && !used.has(c.connId)) getApp().removeConnection(c.connId);
    }
  });
  void getLocalShells();
}
