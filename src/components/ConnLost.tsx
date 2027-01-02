import { useEffect, useState } from "react";
import { type ConnState } from "../state/app";
import { stopRetrying } from "../state/autoReconnect";
import { reconnectAction } from "../state/connect";

/** Seconds until `at`, counting down; 0 if it is over. */
function useSecondsTo(at: number | undefined): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!at) return;
    const t = window.setInterval(() => tick((n) => n + 1), 500);
    return () => window.clearInterval(t);
  }, [at]);
  return at ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : 0;
}

/** What a pane shows while its connection is not there: what is going on, and the ways out. */
export function ConnLost({ conn, otherwise, keys }: { conn: ConnState; /** if nothing is going on */ otherwise: string; keys?: boolean }) {
  const { status, retry } = conn;
  const seconds = useSecondsTo(status === "closed" ? retry?.at : undefined);
  const busy = status === "reconnecting";
  const nth = retry && retry.attempt > 1 ? ` (attempt ${retry.attempt})` : "";
  // never connected since the start: it is a tab from the last time
  const verb = conn.connId.startsWith("saved:") ? "Connect" : "Reconnect";
  return (
    <>
      <span title={conn.reason}>
        {busy ? `${verb}ing…${nth}` : retry ? `Connection lost — trying again ${seconds ? `in ${seconds} s` : "now"}${nth}` : otherwise}
      </span>
      {!busy && (
        <button className="btn btn--sm btn--primary" onClick={() => reconnectAction(conn.connId)}>
          {retry ? "Reconnect now" : verb} {keys && <kbd>Enter</kbd>}
        </button>
      )}
      {retry && (
        <button className="btn btn--sm" title="Stop trying to reconnect" onClick={() => stopRetrying(conn.connId)}>
          Stop
        </button>
      )}
    </>
  );
}
