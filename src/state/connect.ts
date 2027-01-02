// Connection workflow: sshConnect with auth prompts, tab creation, reconnect, disconnect.
import {
  AUTH_REQUIRED,
  type ConnInfo,
  type SessionProfile,
  UNREACHABLE,
  onConnClosed,
  onHostKeyPrompt,
  sshConnect,
  sshDisconnect,
  storeUpsertSession,
} from "../api";
import { authPrompt } from "../dialogs/AuthPrompt";
import { showHostKeyPrompt } from "../dialogs/HostKeyDialog";
import { errMsg } from "../lib/util";
import { reopen, setReconnectHandler } from "../terminal/registry";
import { type ConnState, type PaneKind, getActiveTab, getApp, getFocusedPane, sessionForConn } from "./app";
import { onForwardError } from "./events";
import { listPanes } from "./layout";
import { toast } from "./ui";

export interface ConnectTarget {
  sessionId?: string | null;
  profile?: SessionProfile | null;
}

/** Parses "AUTH_REQUIRED:password:<msg>" / "AUTH_REQUIRED:passphrase:<msg>". */
export function parseAuthRequired(msg: string, fallbackKind: "password" | "passphrase") {
  const rest = msg.slice(AUTH_REQUIRED.length);
  const i = rest.indexOf(":");
  const head = (i >= 0 ? rest.slice(0, i) : rest).trim().toLowerCase();
  if (head === "password" || head === "passphrase") {
    return { kind: head as "password" | "passphrase", message: i >= 0 ? rest.slice(i + 1).trim() : "" };
  }
  return { kind: fallbackKind, message: rest.trim() };
}

const pending = new Set<string>();

/** A saved password-auth session for the same user@host:port as an ad-hoc (quick connect) profile. */
function matchingSession(p: SessionProfile): SessionProfile | undefined {
  return getApp().sessions.find(
    (x) => x.auth === "password" && x.host.toLowerCase() === p.host.toLowerCase() && x.port === p.port && x.username === p.username,
  );
}

/** Runs the connect + auth-prompt loop. Resolves null if cancelled or failed (errors are toasted). */
export async function connect(target: ConnectTarget): Promise<ConnInfo | null> {
  const s = getApp();
  const session = target.sessionId ? s.sessions.find((x) => x.id === target.sessionId) : (target.profile ?? undefined);
  const label = session
    ? `${session.name || session.host} (${session.username ? session.username + "@" : ""}${session.host}${session.port !== 22 ? ":" + session.port : ""})`
    : "server";
  const key = target.sessionId ?? target.profile?.id ?? label;
  if (pending.has(key)) {
    toast.info(`Already connecting to ${session?.name ?? label}…`);
    return null;
  }
  pending.add(key);
  const progressId = toast.progress(`Connecting to ${label}…`);
  let password: string | null = null;
  let passphrase: string | null = null;
  let save = false;
  let attempts = 0;
  try {
    for (;;) {
      try {
        const info = await sshConnect({
          sessionId: target.sessionId ?? null,
          profile: target.sessionId ? null : (target.profile ?? null),
          password,
          passphrase,
        });
        toast.dismiss(progressId);
        let savedId: string | null = null;
        if (save && target.sessionId && session) {
          storeUpsertSession({ ...session, savePassword: true }, password ?? undefined, passphrase ?? undefined)
            .then((saved) => getApp().upsertSessionLocal(saved))
            .catch((e) => toast.error("Could not save credentials", e));
        } else if (save && !target.sessionId && target.profile && password) {
          // quick connect: store the password on the matching saved session, or save this one as a new session
          const match = matchingSession(target.profile);
          try {
            const saved = await storeUpsertSession({ ...(match ?? target.profile), savePassword: true }, password);
            getApp().upsertSessionLocal(saved);
            savedId = saved.id;
            toast.success(match ? `Password saved to “${saved.name}”` : `Saved “${saved.name}” to Sessions with its password`);
          } catch (e) {
            toast.error("Could not save the password", e);
          }
        }
        getApp().addConnection({
          connId: info.connId,
          label: info.label,
          // linked to the saved session from now on, so a reconnect uses the stored password
          sessionId: savedId ?? info.sessionId ?? target.sessionId ?? null,
          profile: target.sessionId ? null : (target.profile ?? null),
        });
        return savedId ? { ...info, sessionId: savedId } : info;
      } catch (e) {
        const msg = errMsg(e);
        if (msg.startsWith(AUTH_REQUIRED)) {
          const parsed = parseAuthRequired(msg, session?.auth === "key" ? "passphrase" : "password");
          const quickSave = !target.sessionId && target.profile?.auth === "password" && parsed.kind === "password";
          const match = quickSave ? matchingSession(target.profile!) : undefined;
          const r = await authPrompt({
            kind: parsed.kind,
            target: label,
            message: parsed.message,
            retry: attempts > 0,
            canSave: !!target.sessionId || quickSave,
            saveLabel: !quickSave
              ? undefined
              : match
                ? `Save password to session “${match.name || match.host}”`
                : `Save password and add “${target.profile!.name}” to Sessions`,
          });
          attempts++;
          if (!r) {
            toast.dismiss(progressId);
            return null;
          }
          if (parsed.kind === "password") password = r.secret;
          else passphrase = r.secret;
          save = r.save;
          continue;
        }
        toast.dismiss(progressId);
        toast.error(`Connection to ${label} failed`, msg.startsWith(UNREACHABLE) ? msg.slice(UNREACHABLE.length) : msg);
        return null;
      }
    }
  } finally {
    pending.delete(key);
  }
}

export async function connectAndOpen(target: ConnectTarget, kind: PaneKind = "terminal") {
  const info = await connect(target);
  if (info) getApp().openTab({ connId: info.connId, kind, sessionId: info.sessionId ?? target.sessionId ?? null });
  return info;
}

export const targetOf = (c: ConnState): ConnectTarget => (c.sessionId ? { sessionId: c.sessionId } : { profile: c.profile });

/** One attempt with what is saved: no question about a password, no messages. */
export async function tryConnect(target: ConnectTarget): Promise<{ info?: ConnInfo; error?: string }> {
  try {
    const { sessionId = null, profile = null } = target;
    return { info: await sshConnect({ sessionId, profile: sessionId ? null : profile, password: null, passphrase: null }) };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

/** set by state/autoReconnect.ts (avoids an import cycle) */
let auto: { onLost: (c: ConnState) => boolean; retryNow: (connId: string) => unknown } | null = null;
export function setAutoReconnect(a: NonNullable<typeof auto>) {
  auto = a;
}

/** "Reconnect" in the menus and on Enter: does not end the attempts Hi-Way makes by itself. */
export function reconnectAction(connId: string) {
  if (auto && getApp().connections[connId]?.retry) void auto.retryNow(connId);
  else void reconnect(connId);
}

/** Reconnects a closed connection and re-attaches all of its panes. */
export async function reconnect(connId: string): Promise<boolean> {
  const c = getApp().connections[connId];
  if (!c) return false;
  if (c.status === "reconnecting") return false;
  getApp().setRetry(connId, null);
  getApp().setConnStatus(connId, "reconnecting", c.reason);
  const info = await connect(targetOf(c));
  if (!info) {
    getApp().setConnStatus(connId, "closed", c.reason);
    return false;
  }
  getApp().migrateConnection(connId, info.connId);
  return true;
}

/** Enter-key action on an exited / disconnected / failed terminal pane. */
function reconnectPane(paneId: string) {
  const pane = getApp().panes[paneId];
  if (!pane) return;
  const conn = getApp().connections[pane.connId];
  if (conn?.status === "connected") reopen(paneId);
  else if (conn) reconnectAction(pane.connId);
  else toast.error("This connection no longer exists");
}

export async function disconnect(connId: string) {
  try {
    await sshDisconnect(connId);
  } catch (e) {
    toast.error("Disconnect failed", e);
  }
  // conn-closed will usually also arrive; marking twice is harmless
  getApp().setConnStatus(connId, "closed", "disconnected");
}

/** Close a connection entry entirely (closes its panes too). */
export async function forgetConnection(connId: string) {
  const s = getApp();
  if (s.connections[connId]?.status === "connected") await disconnect(connId);
  const ids = Object.values(getApp().panes)
    .filter((p) => p.connId === connId)
    .map((p) => p.id);
  ids.forEach((id) => getApp().closePane(id));
  getApp().removeConnection(connId);
}

/** Opens a new tab with a terminal on the focused pane's connection (tmux "c"). */
export function duplicateTab(connId?: string) {
  const id = connId ?? getFocusedPane()?.connId;
  if (!id) return toast.info("No active connection to duplicate");
  const c = getApp().connections[id];
  if (!c || c.status !== "connected") return toast.warn("Connection is closed — reconnect first");
  const tab = getActiveTab();
  getApp().openTab({ connId: id, runStartup: false, sessionId: c.sessionId ?? tab?.sessionId ?? null });
}

/** Opens an SFTP pane for a connection: split beside the focused pane, or a new tab. */
export function openSftp(opts: { connId?: string; paneId?: string; newTab?: boolean } = {}) {
  const pane = opts.paneId ? getApp().panes[opts.paneId] : getFocusedPane();
  const connId = opts.connId ?? pane?.connId;
  if (!connId) return toast.info("Open a connection first");
  const c = getApp().connections[connId];
  if (c?.local) return toast.info("SFTP is only available for SSH connections");
  if (!c || c.status !== "connected") return toast.warn("Connection is closed — reconnect first");
  if (opts.newTab || !pane || pane.connId !== connId) {
    getApp().openTab({ connId, kind: "sftp" });
    return;
  }
  // a dual-pane browser needs room: split side by side when wide, stacked when tall, else new tab
  const el = document.querySelector<HTMLElement>(`[data-pane-id="${pane.id}"]`);
  const w = el?.clientWidth ?? 0;
  const h = el?.clientHeight ?? 0;
  if (w >= 900) getApp().splitFocused("row", "sftp", pane.id);
  else if (h >= 520 && w >= 480) getApp().splitFocused("col", "sftp", pane.id);
  else getApp().openTab({ connId, kind: "sftp" });
}

export function connLabel(connId: string) {
  const c = getApp().connections[connId];
  const s = sessionForConn(connId);
  return s?.name ? `${s.name} — ${c?.label ?? ""}` : (c?.label ?? connId);
}

let wired = false;
export function wireConnectionEvents() {
  if (wired) return;
  wired = true;
  setReconnectHandler(reconnectPane);
  onHostKeyPrompt(showHostKeyPrompt).catch(() => {});
  onConnClosed(({ connId, reason }) => {
    const c = getApp().connections[connId];
    if (!c) return;
    const wasConnected = c.status === "connected";
    getApp().setConnStatus(connId, "closed", reason);
    if (!wasConnected || reason === "disconnected") return;
    const again = auto?.onLost(c);
    const s = getApp();
    const tab = getActiveTab();
    // a pane in front of the user says so itself, with its buttons where the message would be
    if (again && tab && listPanes(tab.layout).some((p) => s.panes[p]?.connId === connId)) return;
    toast.warn(`${c.label}: ${reason || "connection closed"}`, again ? "Hi-Way is reconnecting by itself." : undefined);
  }).catch(() => {});
  onForwardError(({ connId, error }) => {
    const c = getApp().connections[connId];
    toast.error(`Port forward failed${c ? ` on ${c.label}` : ""}`, error);
  }).catch(() => {});
}
