import { cls } from "../lib/util";
import { isProduction, useApp } from "../state/app";
import { listPanes } from "../state/layout";
import { useSettings } from "../state/settings";
import { showKeyHelp } from "../dialogs/KeyHelp";
import { resetZoom } from "../state/zoom";

export function StatusBar() {
  const tab = useApp((s) => s.tabs.find((t) => t.id === s.activeTabId));
  const pane = useApp((s) => (tab ? s.panes[tab.focusedPaneId] : undefined));
  const conn = useApp((s) => (pane ? s.connections[pane.connId] : undefined));
  const production = useApp((s) => isProduction(s, pane?.connId));
  const size = useApp((s) => (pane ? s.termSizes[pane.id] : undefined));
  const prefix = useApp((s) => s.prefixActive);
  const nConns = useApp((s) => Object.values(s.connections).filter((c) => c.status === "connected" && !c.local).length);
  const prefixKey = useSettings((s) => s.prefixKey);
  const zoom = useSettings((s) => s.uiZoom);
  const paneCount = tab ? listPanes(tab.layout).length : 0;

  return (
    <footer className="statusbar">
      <span className={cls("sb-item", "sb-conn")}>
        <span className={cls("dot", conn ? (conn.status === "connected" ? "dot--ok" : conn.status === "reconnecting" ? "dot--busy" : conn.lazy ? "dot--off" : "dot--bad") : "dot--off")} />
        {conn ? conn.label : "Not connected"}
        {conn && conn.status !== "connected" && <span className="muted"> · {conn.status === "reconnecting" ? "connecting" : conn.lazy ? "not connected yet" : "closed"}</span>}
      </span>
      {production && <span className="sb-item sb-production">PRODUCTION</span>}
      {pane?.kind === "terminal" && size && (
        <span className="sb-item mono" title="Terminal size">
          {size.cols}×{size.rows}
        </span>
      )}
      {pane?.kind === "sftp" && <span className="sb-item">SFTP</span>}
      {paneCount > 1 && <span className="sb-item">{paneCount} panes{tab?.zoomedPaneId ? " · zoomed" : ""}</span>}
      {tab?.broadcast && <span className="sb-item sb-broadcast">BROADCAST</span>}
      <span className="sb-spacer" />
      {zoom !== 1 && (
        <span className="sb-item sb-zoom" title="App zoom (Ctrl+= / Ctrl+-) · click or Ctrl+0 to reset" onClick={resetZoom}>
          {Math.round(zoom * 100)}%
        </span>
      )}
      <span className={cls("sb-item", "sb-prefix", prefix && "sb-prefix--on")} title="tmux-style prefix key" onClick={showKeyHelp}>
        {prefix ? `${prefixKey} …` : prefixKey}
      </span>
      <span className="sb-item">
        {nConns} connection{nConns === 1 ? "" : "s"}
      </span>
    </footer>
  );
}
