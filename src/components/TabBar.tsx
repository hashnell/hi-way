import { useState } from "react";
import { openForwardManager } from "../dialogs/ForwardManager";
import { beginDrag, useDropTarget } from "../lib/dnd";
import { cls } from "../lib/util";
import { closeOtherTabs, closeTabAction, toggleBroadcastAction } from "../state/actions";
import { type Tab, getApp, isProduction, useApp } from "../state/app";
import { disconnect, duplicateTab, openSftp, reconnectAction } from "../state/connect";
import { listPanes } from "../state/layout";
import { showMenu } from "../state/ui";
import { Icon } from "./Icon";

export function TabBar() {
  const tabs = useApp((s) => s.tabs);
  const activeTabId = useApp((s) => s.activeTabId);
  const end = useDropTarget({
    accept: (d) => d.type === "tab",
    onDrop: (d) => getApp().moveTab(d.data.id, getApp().tabs.length),
  });
  return (
    <div className="tabbar" role="tablist">
      {tabs.map((t, i) => (
        <TabItem key={t.id} tab={t} index={i} active={t.id === activeTabId} />
      ))}
      <div className={cls("tabbar__end", end.isOver && "tabbar__end--drop")} {...end.dropProps} />
    </div>
  );
}

function TabItem({ tab, index, active }: { tab: Tab; index: number; active: boolean }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(tab.title);
  const session = useApp((s) => (tab.sessionId ? s.sessions.find((x) => x.id === tab.sessionId) : undefined));
  const status = useApp((s) => {
    const ids = listPanes(tab.layout);
    let bad = 0;
    let busy = 0;
    let off = 0; // from the last time, not connected yet
    for (const id of ids) {
      const p = s.panes[id];
      const c = p ? s.connections[p.connId] : undefined;
      if (c?.lazy) off++;
      else if (c?.status === "reconnecting") busy++;
      else if (!p || !c || c.status === "closed" || p.status === "disconnected" || p.status === "error" || p.status === "exited") bad++;
      else if (p.status === "opening") busy++;
    }
    return off === ids.length ? "off" : bad === ids.length ? "bad" : bad || busy ? "busy" : "ok";
  });
  const paneCount = listPanes(tab.layout).length;
  const firstPane = useApp((s) => s.panes[listPanes(tab.layout)[0]]);
  const connId = firstPane?.connId;
  const conn = useApp((s) => (connId ? s.connections[connId] : undefined));
  const production = useApp((s) => listPanes(tab.layout).some((id) => isProduction(s, s.panes[id]?.connId)));

  const { dropProps, isOver } = useDropTarget({
    accept: (d) => d.type === "tab" && d.data.id !== tab.id,
    onDrop: (d, e, el) => {
      const r = el.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      getApp().moveTab(d.data.id, index + (after ? 1 : 0));
    },
  });

  const commit = () => {
    setEditing(false);
    getApp().renameTab(tab.id, val);
  };

  return (
    <div
      role="tab"
      aria-selected={active}
      className={cls("tab", active && "tab--active", production && "tab--production", isOver && "tab--drop")}
      style={session?.colorTag ? ({ "--tab-color": session.colorTag } as React.CSSProperties) : undefined}
      {...dropProps}
      onClick={() => getApp().activateTab(tab.id)}
      onAuxClick={(e) => {
        if (e.button === 1) void closeTabAction(tab.id);
      }}
      onDoubleClick={() => {
        setVal(tab.title);
        setEditing(true);
      }}
      onPointerDown={(e) => !editing && beginDrag(e, { type: "tab", data: { id: tab.id }, label: tab.title })}
      onContextMenu={(e) =>
        showMenu(e, [
          { label: "Rename…", onClick: () => (setVal(tab.title), setEditing(true)) },
          { label: "Duplicate tab", disabled: conn?.status !== "connected", onClick: () => duplicateTab(connId) },
          ...(conn?.local
            ? []
            : [
                { label: "Open SFTP", disabled: conn?.status !== "connected", onClick: () => connId && openSftp({ connId, newTab: true }) },
                { label: "Port forwarding…", disabled: conn?.status !== "connected", onClick: () => connId && openForwardManager(connId) },
              ]),
          { label: "Broadcast input to all panes", checked: tab.broadcast, onClick: () => void toggleBroadcastAction(tab.id) },
          ...(conn?.local
            ? []
            : [
                { separator: true },
                conn?.status === "connected"
                  ? { label: "Disconnect", onClick: () => connId && void disconnect(connId) }
                  : { label: "Reconnect", disabled: !conn, onClick: () => connId && reconnectAction(connId) },
              ]),
          { separator: true },
          { label: "Close other tabs", onClick: () => void closeOtherTabs(tab.id) },
          { label: "Close tab", danger: true, onClick: () => void closeTabAction(tab.id) },
        ])
      }
      title={`${tab.title}${production ? " — PRODUCTION" : ""}${index < 10 ? `  (Prefix ${(index + 1) % 10})` : ""}`}
    >
      <span className={cls("dot", `dot--${status}`)} />
      {editing ? (
        <input
          className="tab__input"
          autoFocus
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onBlur={commit}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") setEditing(false);
          }}
          onFocus={(e) => e.target.select()}
        />
      ) : (
        <span className="tab__title">{tab.title}</span>
      )}
      {paneCount > 1 && <span className="tab__count">{paneCount}</span>}
      {tab.broadcast && (
        <span className="tab__bc" title="Broadcast on">
          <Icon name="broadcast" size={12} />
        </span>
      )}
      <button
        className="tab__close"
        title="Close tab"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          void closeTabAction(tab.id);
        }}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}
