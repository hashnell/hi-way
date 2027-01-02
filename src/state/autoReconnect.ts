// Reconnects by itself after a network drop or the PC's sleep (Settings → Behaviour).
//
// It tries again only while the server cannot be reached. Once the server answers and says no, or
// needs a password that is not saved, that is for the user: repeating a refused log-in gets people
// locked out (fail2ban). Nothing typed is kept to make this work.
import { AUTH_REQUIRED, UNREACHABLE, connCheck, sshDisconnect } from "../api";
import { type ConnState, getApp, sessionForConn } from "./app";
import { reconnect, setAutoReconnect, targetOf, tryConnect } from "./connect";
import { getSettings, useSettings } from "./settings";
import { toast } from "./ui";
import { useVault, vaultOpen } from "./vault";

/** Seconds before each attempt; the last one is for all that follow. */
const DELAYS = [2, 4, 8, 15, 30];
const MAX_ATTEMPTS = 20;
/** A connection that broke again this soon goes on counting, or one that never lasts would be made for ever. */
const LASTING = 60_000;
/** The clock jumped this far between two looks at it: the PC was asleep. (Hidden windows look once a minute.) */
const SLEPT = 90_000;

/** connections made here → the attempt that made them */
const madeBy = new Map<string, number>();

/** Whether a broken connection is still good for something: a pane, or port forwards of its own. */
function wanted(connId: string): boolean {
  const s = getApp();
  return Object.values(s.panes).some((p) => p.connId === connId) || !!sessionForConn(connId)?.forwards?.some((f) => f.autoStart);
}

function schedule(connId: string, attempt: number) {
  const delay = DELAYS[Math.min(attempt, DELAYS.length) - 1];
  getApp().setRetry(connId, { attempt, at: Date.now() + delay * 1000 });
}

/** A connection was lost. True if it is going to be made again. */
function onLost(c: ConnState): boolean {
  const before = Date.now() - c.connectedAt < LASTING ? (madeBy.get(c.connId) ?? 0) : 0;
  madeBy.delete(c.connId);
  if (!getSettings().autoReconnect || c.local || !wanted(c.connId) || before >= MAX_ATTEMPTS) return false;
  schedule(c.connId, before + 1);
  return true;
}

/** The user does not want to wait. `asked`: then a password may be asked for. */
const retryNow = (connId: string) => attempt(connId, true);

export const stopRetrying = (connId: string) => getApp().setRetry(connId, null);

async function attempt(connId: string, asked = false) {
  const c = getApp().connections[connId];
  if (!c?.retry || c.status !== "closed") return;
  if (!wanted(connId)) return stopRetrying(connId);
  const n = c.retry.attempt;
  getApp().setConnStatus(connId, "reconnecting", c.reason);
  const r = await tryConnect(targetOf(c));
  const now = getApp().connections[connId];
  const stopped = !now?.retry || !wanted(connId);
  if (r.info) {
    // stopped, or its panes were closed, while this was under way
    if (stopped) void sshDisconnect(r.info.connId).catch(() => {});
    else {
      madeBy.set(r.info.connId, n);
      getApp().addConnection({ connId: r.info.connId, label: r.info.label, sessionId: c.sessionId, profile: c.profile });
      return getApp().migrateConnection(connId, r.info.connId);
    }
  }
  if (!now) return;
  getApp().setConnStatus(connId, "closed", now.reason);
  if (stopped) return stopRetrying(connId);
  const msg = r.error ?? "";
  if (msg.startsWith(UNREACHABLE) && n < MAX_ATTEMPTS) return schedule(connId, n + 1);
  stopRetrying(connId);
  if (msg.startsWith(AUTH_REQUIRED)) {
    if (asked) return void reconnect(connId);
    toast.warn(`${c.label} can be reached again`, "Its password or passphrase is not saved: press Enter in the terminal, or Reconnect, to log in.");
  } else toast.error(`Could not reconnect to ${c.label}`, msg.startsWith(UNREACHABLE) ? msg.slice(UNREACHABLE.length) : msg);
}

/** Starts the attempts that are due; all of them if `now`. While locked, saved passwords are out of reach. */
function look(now = false) {
  if (!vaultOpen()) return;
  for (const c of Object.values(getApp().connections))
    if (c.retry && c.status === "closed" && (now || c.retry.at <= Date.now())) void attempt(c.connId);
}

let wired = false;
export function wireAutoReconnect() {
  if (wired) return;
  wired = true;
  setAutoReconnect({ onLost, retryNow });
  let last = Date.now();
  window.setInterval(() => {
    const gap = Date.now() - last;
    last = Date.now();
    // Connections do not survive a longer sleep, but nothing says so for a minute and a half.
    if (gap > SLEPT && getSettings().autoReconnect)
      for (const c of Object.values(getApp().connections))
        if (!c.local && c.status === "connected") void connCheck(c.connId).catch(() => {});
    look();
  }, 1000);
  window.addEventListener("online", () => look(true));
  useVault.subscribe((s, prev) => s.state === "unlocked" && prev.state !== "unlocked" && look(true));
  useSettings.subscribe((s, prev) => {
    if (s.autoReconnect || !prev.autoReconnect) return;
    for (const c of Object.values(getApp().connections)) if (c.retry) stopRetrying(c.connId);
  });
}
