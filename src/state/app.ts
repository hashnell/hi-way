import { create } from "zustand";
import type { Folder, SessionProfile, Store } from "../api";
import { uuid } from "../lib/util";
import {
  type Direction,
  type LayoutNode,
  type SplitDir,
  leaf,
  listPanes,
  neighbor,
  removePane,
  setRatio,
  splitPane,
  swapPanes,
} from "./layout";

export type PaneKind = "terminal" | "sftp";
export type PaneStatus = "opening" | "open" | "exited" | "disconnected" | "error";

export interface PaneState {
  id: string;
  kind: PaneKind;
  connId: string;
  /** bumped on reconnect so SFTP panes re-initialize */
  gen: number;
  status: PaneStatus;
  runStartup: boolean;
  message?: string;
  /** SFTP: the folders shown, to come back to after a reconnect or a restart */
  folders?: { local?: string; remote?: string };
}

export interface Tab {
  id: string;
  title: string;
  customTitle: boolean;
  sessionId: string | null;
  layout: LayoutNode;
  focusedPaneId: string;
  /** panes focused before the focused one, most recent last: closing it goes back to the last */
  focusHistory: string[];
  zoomedPaneId: string | null;
  broadcast: boolean;
}

export interface ConnState {
  connId: string;
  label: string;
  sessionId: string | null;
  status: "connected" | "closed" | "reconnecting";
  reason?: string;
  /** ad-hoc profile for quick-connect connections (used for reconnect / save as session) */
  profile?: SessionProfile | null;
  /** set for a local shell (PowerShell, cmd…) instead of an SSH connection */
  local?: { shellId: string } | null;
  connectedAt: number;
  /** lost, and about to be made again (state/autoReconnect.ts): which attempt is next, and when */
  retry?: { attempt: number; at: number } | null;
  /** from the last time Hi-Way ran; connects when its tab is first shown (state/restore.ts) */
  lazy?: boolean;
}

interface AppState {
  // session store
  folders: Folder[];
  sessions: SessionProfile[];
  storeLoaded: boolean;
  storeError: string | null;

  connections: Record<string, ConnState>;
  tabs: Tab[];
  activeTabId: string | null;
  panes: Record<string, PaneState>;
  termSizes: Record<string, { cols: number; rows: number }>;
  searchOpen: Record<string, boolean>;
  prefixActive: boolean;

  setStore: (s: Store) => void;
  setStoreError: (e: string | null) => void;
  upsertSessionLocal: (s: SessionProfile) => void;
  removeSessionLocal: (id: string) => void;
  setFoldersLocal: (f: Folder[]) => void;

  addConnection: (c: Omit<ConnState, "status" | "connectedAt">) => void;
  setConnStatus: (connId: string, status: ConnState["status"], reason?: string) => void;
  setRetry: (connId: string, retry: ConnState["retry"]) => void;
  removeConnection: (connId: string) => void;
  /** re-points all panes from one connection to another (after reconnect) */
  migrateConnection: (oldId: string, newId: string) => void;

  /** puts back the tabs of the last time, before any that are open already */
  restoreTabs: (r: { tabs: Tab[]; panes: Record<string, PaneState>; connections: ConnState[]; activeTabId: string }) => void;
  openTab: (opts: { connId: string; kind?: PaneKind; title?: string; sessionId?: string | null; runStartup?: boolean }) => string;
  splitFocused: (dir: SplitDir, kind?: PaneKind, paneId?: string) => string | null;
  closePane: (paneId: string) => void;
  closeTab: (tabId: string) => void;
  focusPane: (paneId: string) => void;
  focusDirection: (dir: Direction) => void;
  focusNextPane: (delta: number) => void;
  swapWithNext: (delta: number) => void;
  toggleZoom: (tabId?: string) => void;
  setSplitRatio: (tabId: string, splitId: string, ratio: number) => void;
  toggleBroadcast: (tabId?: string) => void;
  renameTab: (tabId: string, title: string) => void;
  moveTab: (tabId: string, toIndex: number) => void;
  activateTab: (tabId: string) => void;
  cycleTab: (delta: number) => void;
  selectTabIndex: (i: number) => void;
  setPaneStatus: (paneId: string, status: PaneStatus, message?: string) => void;
  setPaneFolder: (paneId: string, side: "local" | "remote", path: string) => void;
  setTermSize: (paneId: string, cols: number, rows: number) => void;
  setSearchOpen: (paneId: string, open: boolean) => void;
  setPrefix: (on: boolean) => void;
}

export const useApp = create<AppState>((set, get) => {
  const updateTab = (tabId: string, fn: (t: Tab) => Tab) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? fn(t) : t)) }));

  const activeTab = () => {
    const s = get();
    return s.tabs.find((t) => t.id === s.activeTabId) ?? null;
  };

  /** `t` with `paneId` focused; the pane focused until now goes on the focus history */
  const focusIn = (t: Tab, paneId: string): Tab =>
    t.focusedPaneId === paneId
      ? t
      : {
          ...t,
          focusedPaneId: paneId,
          focusHistory: [...t.focusHistory.filter((id) => id !== paneId && id !== t.focusedPaneId), t.focusedPaneId],
        };

  const makePane = (connId: string, kind: PaneKind, runStartup: boolean): PaneState => ({
    id: uuid(),
    kind,
    connId,
    gen: 0,
    status: kind === "terminal" ? "opening" : "open",
    runStartup,
  });

  return {
    folders: [],
    sessions: [],
    storeLoaded: false,
    storeError: null,
    connections: {},
    tabs: [],
    activeTabId: null,
    panes: {},
    termSizes: {},
    searchOpen: {},
    prefixActive: false,

    setStore: (s) => set({ folders: s.folders ?? [], sessions: s.sessions ?? [], storeLoaded: true, storeError: null }),
    setStoreError: (e) => set({ storeError: e, storeLoaded: true }),
    upsertSessionLocal: (sess) =>
      set((s) => {
        const i = s.sessions.findIndex((x) => x.id === sess.id);
        const sessions = [...s.sessions];
        if (i >= 0) sessions[i] = sess;
        else sessions.push(sess);
        return { sessions };
      }),
    removeSessionLocal: (id) => set((s) => ({ sessions: s.sessions.filter((x) => x.id !== id) })),
    setFoldersLocal: (folders) => set({ folders }),

    addConnection: (c) =>
      set((s) => ({ connections: { ...s.connections, [c.connId]: { ...c, status: "connected", connectedAt: Date.now() } } })),
    setConnStatus: (connId, status, reason) =>
      set((s) => {
        const c = s.connections[connId];
        if (!c) return s;
        const panes = { ...s.panes };
        if (status === "closed") {
          for (const p of Object.values(panes)) {
            if (p.connId === connId) panes[p.id] = { ...p, status: "disconnected", message: reason };
          }
        }
        return { connections: { ...s.connections, [connId]: { ...c, status, reason, lazy: undefined } }, panes };
      }),
    setRetry: (connId, retry) =>
      set((s) => {
        const c = s.connections[connId];
        // no change, no notice: reconnect() calls this while state/restore.ts is listening for tabs to connect
        return c && (c.retry ?? null) !== (retry ?? null) ? { connections: { ...s.connections, [connId]: { ...c, retry } } } : s;
      }),
    removeConnection: (connId) =>
      set((s) => {
        const connections = { ...s.connections };
        delete connections[connId];
        return { connections };
      }),
    migrateConnection: (oldId, newId) =>
      set((s) => {
        const panes = { ...s.panes };
        for (const p of Object.values(panes)) {
          if (p.connId === oldId) {
            panes[p.id] = { ...p, connId: newId, gen: p.gen + 1, status: p.kind === "terminal" ? "opening" : "open", message: undefined };
          }
        }
        const connections = { ...s.connections };
        delete connections[oldId];
        return { panes, connections };
      }),

    restoreTabs: (r) =>
      set((s) => ({
        connections: { ...s.connections, ...Object.fromEntries(r.connections.map((c) => [c.connId, c])) },
        panes: { ...s.panes, ...r.panes },
        tabs: [...r.tabs, ...s.tabs],
        activeTabId: s.activeTabId ?? r.activeTabId,
      })),

    openTab: ({ connId, kind = "terminal", title, sessionId, runStartup = true }) => {
      const s = get();
      const conn = s.connections[connId];
      const pane = makePane(connId, kind, runStartup);
      const sess = (sessionId ?? conn?.sessionId) ? s.sessions.find((x) => x.id === (sessionId ?? conn?.sessionId)) : undefined;
      const tab: Tab = {
        id: uuid(),
        title: title ?? (kind === "sftp" ? "SFTP · " : "") + (sess?.name ?? conn?.label ?? "Terminal"),
        customTitle: false,
        sessionId: sessionId ?? conn?.sessionId ?? null,
        layout: leaf(pane.id),
        focusedPaneId: pane.id,
        focusHistory: [],
        zoomedPaneId: null,
        broadcast: false,
      };
      set({ tabs: [...s.tabs, tab], activeTabId: tab.id, panes: { ...s.panes, [pane.id]: pane } });
      return pane.id;
    },

    splitFocused: (dir, kind = "terminal", paneId) => {
      const s = get();
      const tab = paneId ? s.tabs.find((t) => listPanes(t.layout).includes(paneId)) : activeTab();
      if (!tab) return null;
      const target = paneId ?? tab.focusedPaneId;
      const src = s.panes[target];
      if (!src) return null;
      const pane = makePane(src.connId, kind, false);
      set({
        panes: { ...s.panes, [pane.id]: pane },
        tabs: s.tabs.map((t) =>
          t.id === tab.id
            ? { ...focusIn(t, pane.id), layout: splitPane(t.layout, target, pane.id, dir), zoomedPaneId: null }
            : t,
        ),
      });
      return pane.id;
    },

    closePane: (paneId) =>
      set((s) => {
        const tab = s.tabs.find((t) => listPanes(t.layout).includes(paneId));
        const panes = { ...s.panes };
        delete panes[paneId];
        const termSizes = { ...s.termSizes };
        delete termSizes[paneId];
        if (!tab) return { panes, termSizes };
        const layout = removePane(tab.layout, paneId);
        if (!layout) {
          const idx = s.tabs.findIndex((t) => t.id === tab.id);
          const tabs = s.tabs.filter((t) => t.id !== tab.id);
          const activeTabId =
            s.activeTabId === tab.id ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null) : s.activeTabId;
          return { panes, termSizes, tabs, activeTabId };
        }
        const order = listPanes(tab.layout);
        const remaining = listPanes(layout);
        const focusHistory = tab.focusHistory.filter((id) => id !== paneId && remaining.includes(id));
        let focused = tab.focusedPaneId;
        if (focused === paneId) {
          // back to the pane that was active before this one; none known: the one now in its place
          const i = order.indexOf(paneId);
          focused = focusHistory.pop() ?? remaining[Math.min(i, remaining.length - 1)] ?? remaining[0];
        }
        return {
          panes,
          termSizes,
          tabs: s.tabs.map((t) =>
            t.id === tab.id
              ? { ...t, layout, focusedPaneId: focused, focusHistory, zoomedPaneId: t.zoomedPaneId === paneId ? null : t.zoomedPaneId }
              : t,
          ),
        };
      }),

    closeTab: (tabId) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.id === tabId);
        if (!tab) return s;
        const panes = { ...s.panes };
        for (const p of listPanes(tab.layout)) delete panes[p];
        const idx = s.tabs.findIndex((t) => t.id === tabId);
        const tabs = s.tabs.filter((t) => t.id !== tabId);
        const activeTabId = s.activeTabId === tabId ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null) : s.activeTabId;
        return { tabs, panes, activeTabId };
      }),

    focusPane: (paneId) =>
      set((s) => {
        const tab = s.tabs.find((t) => listPanes(t.layout).includes(paneId));
        if (!tab) return s;
        if (tab.focusedPaneId === paneId && s.activeTabId === tab.id) return s;
        return {
          activeTabId: tab.id,
          tabs: s.tabs.map((t) => (t.id === tab.id ? focusIn(t, paneId) : t)),
        };
      }),

    focusDirection: (dir) => {
      const tab = activeTab();
      if (!tab) return;
      const n = neighbor(tab.layout, tab.focusedPaneId, dir);
      if (n) updateTab(tab.id, (t) => ({ ...focusIn(t, n), zoomedPaneId: t.zoomedPaneId ? n : null }));
    },

    focusNextPane: (delta) => {
      const tab = activeTab();
      if (!tab) return;
      const order = listPanes(tab.layout);
      const i = order.indexOf(tab.focusedPaneId);
      const n = order[(i + delta + order.length) % order.length];
      updateTab(tab.id, (t) => ({ ...focusIn(t, n), zoomedPaneId: t.zoomedPaneId ? n : null }));
    },

    swapWithNext: (delta) => {
      const tab = activeTab();
      if (!tab) return;
      const order = listPanes(tab.layout);
      if (order.length < 2) return;
      const i = order.indexOf(tab.focusedPaneId);
      const other = order[(i + delta + order.length) % order.length];
      updateTab(tab.id, (t) => ({ ...t, layout: swapPanes(t.layout, t.focusedPaneId, other) }));
    },

    toggleZoom: (tabId) => {
      const tab = tabId ? get().tabs.find((t) => t.id === tabId) : activeTab();
      if (!tab) return;
      if (listPanes(tab.layout).length < 2 && !tab.zoomedPaneId) return;
      updateTab(tab.id, (t) => ({ ...t, zoomedPaneId: t.zoomedPaneId ? null : t.focusedPaneId }));
    },

    setSplitRatio: (tabId, splitId, ratio) => updateTab(tabId, (t) => ({ ...t, layout: setRatio(t.layout, splitId, ratio) })),

    toggleBroadcast: (tabId) => {
      const tab = tabId ? get().tabs.find((t) => t.id === tabId) : activeTab();
      if (tab) updateTab(tab.id, (t) => ({ ...t, broadcast: !t.broadcast }));
    },

    renameTab: (tabId, title) =>
      updateTab(tabId, (t) => ({ ...t, title: title.trim() || t.title, customTitle: !!title.trim() })),

    moveTab: (tabId, toIndex) =>
      set((s) => {
        const from = s.tabs.findIndex((t) => t.id === tabId);
        if (from < 0) return s;
        const tabs = [...s.tabs];
        const [t] = tabs.splice(from, 1);
        const idx = Math.max(0, Math.min(tabs.length, toIndex > from ? toIndex - 1 : toIndex));
        tabs.splice(idx, 0, t);
        return { tabs };
      }),

    activateTab: (tabId) => set({ activeTabId: tabId }),

    cycleTab: (delta) => {
      const s = get();
      if (!s.tabs.length) return;
      const i = s.tabs.findIndex((t) => t.id === s.activeTabId);
      set({ activeTabId: s.tabs[(i + delta + s.tabs.length) % s.tabs.length].id });
    },

    selectTabIndex: (i) => {
      const s = get();
      const t = s.tabs[i];
      if (t) set({ activeTabId: t.id });
    },

    setPaneStatus: (paneId, status, message) =>
      set((s) => {
        const p = s.panes[paneId];
        if (!p) return s;
        return { panes: { ...s.panes, [paneId]: { ...p, status, message } } };
      }),

    setPaneFolder: (paneId, side, path) =>
      set((s) => {
        const p = s.panes[paneId];
        if (!p || p.folders?.[side] === path) return s;
        return { panes: { ...s.panes, [paneId]: { ...p, folders: { ...p.folders, [side]: path } } } };
      }),

    setTermSize: (paneId, cols, rows) =>
      set((s) => {
        const cur = s.termSizes[paneId];
        if (cur && cur.cols === cols && cur.rows === rows) return s;
        return { termSizes: { ...s.termSizes, [paneId]: { cols, rows } } };
      }),

    setSearchOpen: (paneId, open) => set((s) => ({ searchOpen: { ...s.searchOpen, [paneId]: open } })),
    setPrefix: (on) => set({ prefixActive: on }),
  };
});

// ── selectors / helpers ──

export const getApp = () => useApp.getState();

export function getActiveTab(): Tab | null {
  const s = getApp();
  return s.tabs.find((t) => t.id === s.activeTabId) ?? null;
}

export function getFocusedPane(): PaneState | null {
  const t = getActiveTab();
  return t ? (getApp().panes[t.focusedPaneId] ?? null) : null;
}

export function tabOfPane(paneId: string): Tab | null {
  return getApp().tabs.find((t) => listPanes(t.layout).includes(paneId)) ?? null;
}

/** What to call a connection: its session's name, or user@host. */
export const connName = (connId: string) => sessionForConn(connId)?.name || (getApp().connections[connId]?.label ?? "server");

/**
 * Whether a connection goes to a server marked as production. A quick connect has no mark of its
 * own: there it counts if any saved session with the same host and port has one.
 */
export function isProduction(s: Pick<AppState, "connections" | "sessions">, connId: string | undefined): boolean {
  const c = connId ? s.connections[connId] : undefined;
  if (!c || c.local) return false;
  const saved = c.sessionId ? s.sessions.find((x) => x.id === c.sessionId) : undefined;
  if (saved || !c.profile) return !!saved?.production;
  const host = c.profile.host.toLowerCase();
  return s.sessions.some((x) => x.production && x.host.toLowerCase() === host && x.port === c.profile!.port);
}

export function sessionForConn(connId: string): SessionProfile | null {
  const s = getApp();
  const c = s.connections[connId];
  if (!c) return null;
  if (c.sessionId) return s.sessions.find((x) => x.id === c.sessionId) ?? null;
  return c.profile ?? null;
}
