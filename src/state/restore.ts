// Brings back the tabs of the last time (Settings → Behaviour): their splits, servers and SFTP
// folders. They are kept in an encrypted file of their own, see src-tauri/src/tabs.rs.
//
// A tab connects when it is first looked at, the one in front right away. So a start with ten tabs
// makes one connection, not ten, and asks for no passwords of servers that are not needed today.
import { type SessionProfile, tabsLoad, tabsSave } from "../api";
import { uuid } from "../lib/util";
import { type ConnState, type PaneState, type Tab, getApp, useApp } from "./app";
import { reconnect } from "./connect";
import { type LayoutNode, type SplitDir, leaf, listPanes } from "./layout";
import { getSettings, useSettings } from "./settings";
import { toast } from "./ui";
import { beforeFlush, vaultOpen } from "./vault";

const SAVE_AFTER = 1500;

type SavedConn = { sessionId: string; label: string } | { profile: SessionProfile; label: string } | { shellId: string; label: string };
interface SavedPane {
  kind: "terminal" | "sftp";
  /** index in `conns` */
  conn: number;
  runStartup: boolean;
  folders?: PaneState["folders"];
}
type SavedNode = SavedPane | { dir: SplitDir; ratio: number; a: SavedNode; b: SavedNode };
interface SavedTab {
  /** only a name the user gave it; any other follows from the server */
  title: string;
  customTitle: boolean;
  sessionId: string | null;
  layout: SavedNode;
  /** which of its panes, counted in order */
  focused: number;
}
interface Saved {
  v: 1;
  conns: SavedConn[];
  tabs: SavedTab[];
  active: number;
}

// ── saving ──

/** What is open now, as text; null if there are no tabs. */
export function describeTabs(): string | null {
  const s = getApp();
  if (!s.tabs.length) return null;
  const conns: SavedConn[] = [];
  const at = new Map<string, number>();
  const connIndex = (c: ConnState) => {
    let i = at.get(c.connId);
    if (i == null) {
      i = conns.length;
      at.set(c.connId, i);
      const label = c.label;
      if (c.local) conns.push({ shellId: c.local.shellId, label });
      else if (c.sessionId) conns.push({ sessionId: c.sessionId, label });
      else conns.push({ profile: c.profile!, label }); // holds no password: the UI never has one to put there
    }
    return i;
  };
  const node = (n: LayoutNode): SavedNode | null => {
    if (n.type === "split") {
      const [a, b] = [node(n.a), node(n.b)];
      return a && b ? { dir: n.dir, ratio: n.ratio, a, b } : (a ?? b);
    }
    const p = s.panes[n.paneId];
    const c = p && s.connections[p.connId];
    if (!c || (!c.local && !c.sessionId && !c.profile)) return null;
    return { kind: p.kind, conn: connIndex(c), runStartup: p.runStartup, folders: p.folders };
  };
  const tabs: SavedTab[] = [];
  let active = 0;
  for (const t of s.tabs) {
    const layout = node(t.layout);
    if (!layout) continue;
    if (t.id === s.activeTabId) active = tabs.length;
    const focused = Math.max(0, listPanes(t.layout).indexOf(t.focusedPaneId));
    tabs.push({ title: t.title, customTitle: t.customTitle, sessionId: t.sessionId, layout, focused });
  }
  return tabs.length ? JSON.stringify({ v: 1, conns, tabs, active } satisfies Saved) : null;
}

/** tabs are saved only once those of the last time are back, or they would be lost */
let ready = false;
let saved: string | null = null;
let timer: number | undefined;

async function save(always = false) {
  clearTimeout(timer);
  timer = undefined;
  if (!ready || !vaultOpen()) return;
  const now = getSettings().restoreTabs ? describeTabs() : null;
  if (now === saved && !always) return;
  try {
    await tabsSave(now);
    saved = now;
  } catch (e) {
    console.warn("could not save the open tabs", e); // a convenience: not worth a message
  }
}

// ── restoring ──

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Puts the saved tabs back. Whatever does not make sense (any more) is left out. */
export function openSavedTabs(text: string): number {
  const data: unknown = JSON.parse(text);
  if (!isObj(data) || data.v !== 1 || !Array.isArray(data.conns) || !Array.isArray(data.tabs)) return 0;
  const { sessions } = getApp();

  const conns = data.conns.map((c: unknown): ConnState | null => {
    if (!isObj(c)) return null;
    const made = { label: str(c.label) ?? "server", sessionId: null, profile: null, local: null, connectedAt: Date.now() };
    const shellId = str(c.shellId);
    if (shellId) return { ...made, connId: `local:${uuid()}`, status: "connected", local: { shellId } };
    const later = { ...made, connId: `saved:${uuid()}`, status: "closed", lazy: true } as const;
    const sessionId = str(c.sessionId);
    if (sessionId) return sessions.some((x) => x.id === sessionId) ? { ...later, sessionId } : null; // deleted since
    const p = c.profile;
    return isObj(p) && str(p.host) && str(p.username) && typeof p.port === "number" ? { ...later, profile: p as unknown as SessionProfile } : null;
  });

  const panes: Record<string, PaneState> = {};
  const used = new Set<ConnState>();
  const node = (n: unknown, depth = 0): LayoutNode | null => {
    if (!isObj(n) || depth > 20) return null;
    if (n.dir === "row" || n.dir === "col") {
      const [a, b] = [node(n.a, depth + 1), node(n.b, depth + 1)];
      const ratio = typeof n.ratio === "number" && n.ratio > 0.02 && n.ratio < 0.98 ? n.ratio : 0.5;
      return a && b ? { type: "split", id: uuid(), dir: n.dir, ratio, a, b } : (a ?? b);
    }
    const conn = typeof n.conn === "number" ? conns[n.conn] : null;
    if (!conn || (n.kind !== "terminal" && n.kind !== "sftp") || (n.kind === "sftp" && conn.local)) return null;
    used.add(conn);
    const id = uuid();
    const f = isObj(n.folders) ? n.folders : {};
    panes[id] = {
      id,
      kind: n.kind,
      connId: conn.connId,
      gen: 0,
      status: conn.lazy ? "disconnected" : "opening",
      runStartup: n.runStartup === true,
      folders: { local: str(f.local), remote: str(f.remote) },
    };
    return leaf(id);
  };

  let active: string | null = null;
  const tabs: Tab[] = [];
  data.tabs.forEach((t: unknown, i) => {
    const layout = isObj(t) ? node(t.layout) : null;
    if (!layout || !isObj(t)) return;
    const ids = listPanes(layout);
    const sessionId = str(t.sessionId) ?? null;
    const first = conns.find((c) => c?.connId === panes[ids[0]].connId);
    const name = sessions.find((x) => x.id === (first?.sessionId ?? sessionId))?.name ?? first?.label;
    const custom = t.customTitle === true && str(t.title);
    const tab: Tab = {
      id: uuid(),
      title: custom || (panes[ids[0]].kind === "sftp" ? "SFTP · " : "") + (name ?? "Terminal"),
      customTitle: !!custom,
      sessionId,
      layout,
      focusedPaneId: (typeof t.focused === "number" && ids[t.focused]) || ids[0],
      focusHistory: [],
      zoomedPaneId: null,
      broadcast: false, // typing into several servers at once is never switched on by itself
    };
    tabs.push(tab);
    if (i === data.active) active = tab.id;
  });
  if (tabs.length) getApp().restoreTabs({ tabs, panes, connections: [...used], activeTabId: active ?? tabs[0].id });
  return tabs.length;
}

/** Connects what the tab in front needs and has not been connected since the start. */
function connectShown() {
  const s = getApp();
  const tab = s.tabs.find((t) => t.id === s.activeTabId);
  if (!tab || !vaultOpen()) return;
  for (const id of new Set(listPanes(tab.layout).map((p) => s.panes[p]?.connId)))
    // one attempt: after that it is an ordinary closed connection, with its Reconnect button
    if (id && s.connections[id]?.lazy && s.connections[id].status === "closed") void reconnect(id);
}

let started = false;
/** Call when the saved sessions are there. */
export async function restoreTabs() {
  if (started || getApp().storeError) return;
  started = true;
  let n = 0;
  try {
    saved = await tabsLoad(); // also claims the tabs for this window, so it is called in any case
    if (saved && getSettings().restoreTabs) n = openSavedTabs(saved);
  } catch (e) {
    toast.warn("Your last tabs could not be reopened", String(e));
  }
  ready = true;
  if (!n) void save();
}

let wired = false;
export function wireTabRestore() {
  if (wired) return;
  wired = true;
  const soon = () => {
    if (ready) timer ??= window.setTimeout(() => void save(), SAVE_AFTER);
  };
  useApp.subscribe((s, prev) => {
    if (s.tabs === prev.tabs && s.panes === prev.panes && s.activeTabId === prev.activeTabId && s.connections === prev.connections) return;
    soon();
    // closed before it was ever connected
    for (const c of Object.values(s.connections))
      if (c.lazy && !Object.values(s.panes).some((p) => p.connId === c.connId)) getApp().removeConnection(c.connId);
    connectShown();
  });
  useSettings.subscribe((s, prev) => s.restoreTabs !== prev.restoreTabs && soon());
  // locking and quitting; always, since a new master password makes what was saved before unreadable
  beforeFlush(() => save(true));
}
