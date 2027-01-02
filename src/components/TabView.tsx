import { useMemo, useRef } from "react";
import { cls } from "../lib/util";
import { closePaneAction } from "../state/actions";
import { type Tab, getApp, isProduction, useApp } from "../state/app";
import { openSftp } from "../state/connect";
import { type SplitRect, computeRects, listPanes } from "../state/layout";
import { SftpPane } from "../sftp/SftpPane";
import { TerminalPane } from "../terminal/TerminalPane";
import { Icon } from "./Icon";

const MIN_W = 120;
const MIN_H = 70;

export function TabView({ tab, active }: { tab: Tab; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { panes: rects, splits } = useMemo(() => computeRects(tab.layout), [tab.layout]);
  const ids = useMemo(() => listPanes(tab.layout), [tab.layout]);
  const multi = ids.length > 1;

  return (
    <div className="tab-view" ref={ref} style={{ display: active ? undefined : "none" }}>
      {ids.map((id) => {
        const r = tab.zoomedPaneId ? (id === tab.zoomedPaneId ? { x: 0, y: 0, w: 1, h: 1 } : null) : rects[id];
        return (
          <div
            key={id}
            className="pane-slot"
            style={
              r
                ? { left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }
                : { display: "none" }
            }
          >
            <PaneFrame
              paneId={id}
              tab={tab}
              focused={tab.focusedPaneId === id}
              visible={active && !!r}
              multi={multi}
            />
          </div>
        );
      })}
      {!tab.zoomedPaneId && splits.map((s) => <Divider key={s.id} split={s} tabId={tab.id} container={ref} />)}
    </div>
  );
}

function Divider({ split, tabId, container }: { split: SplitRect; tabId: string; container: React.RefObject<HTMLDivElement | null> }) {
  const { rect, dir, ratio } = split;
  const style =
    dir === "row"
      ? { left: `calc(${(rect.x + rect.w * ratio) * 100}% - 3px)`, top: `${rect.y * 100}%`, height: `${rect.h * 100}%` }
      : { top: `calc(${(rect.y + rect.h * ratio) * 100}% - 3px)`, left: `${rect.x * 100}%`, width: `${rect.w * 100}%` };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || !container.current) return;
    e.preventDefault();
    const cont = container.current.getBoundingClientRect();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    document.body.classList.add(dir === "row" ? "resizing-col" : "resizing-row");
    const move = (ev: PointerEvent) => {
      let r: number;
      let min: number;
      if (dir === "row") {
        const span = rect.w * cont.width;
        r = ((ev.clientX - cont.left) / cont.width - rect.x) / rect.w;
        min = MIN_W / span;
      } else {
        const span = rect.h * cont.height;
        r = ((ev.clientY - cont.top) / cont.height - rect.y) / rect.h;
        min = MIN_H / span;
      }
      min = Math.min(min, 0.5);
      r = Math.max(min, Math.min(1 - min, r));
      getApp().setSplitRatio(tabId, split.id, r);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing-col", "resizing-row");
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  return (
    <div
      className={cls("divider", dir === "row" ? "divider--v" : "divider--h")}
      style={style}
      onPointerDown={onPointerDown}
      onDoubleClick={() => getApp().setSplitRatio(tabId, split.id, 0.5)}
      title="Drag to resize · double-click to reset"
    />
  );
}

function PaneFrame({ paneId, tab, focused, visible, multi }: { paneId: string; tab: Tab; focused: boolean; visible: boolean; multi: boolean }) {
  const pane = useApp((s) => s.panes[paneId]);
  const conn = useApp((s) => (pane ? s.connections[pane.connId] : undefined));
  const session = useApp((s) => (conn?.sessionId ? s.sessions.find((x) => x.id === conn.sessionId) : undefined));
  const production = useApp((s) => isProduction(s, pane?.connId));
  if (!pane) return null;
  const live = conn?.status === "connected";
  const title = (session?.name ? `${session.name} · ` : "") + (conn?.label ?? "closed connection");
  const statusCls =
    conn?.lazy ? "off" : pane.status === "open" && live ? "ok" : pane.status === "opening" || conn?.status === "reconnecting" ? "busy" : "bad";
  return (
    <div
      data-pane-id={paneId}
      className={cls("pane", focused && multi && "pane--focused", production && "pane--production", tab.broadcast && pane.kind === "terminal" && "pane--broadcast")}
      onMouseDownCapture={() => getApp().focusPane(paneId)}
    >
      <div className="pane__head" onDoubleClick={() => getApp().toggleZoom(tab.id)}>
        <span className={cls("dot", `dot--${statusCls}`)} />
        <Icon name={pane.kind === "sftp" ? "files" : "terminal"} size={13} />
        <span className="pane__title" title={title}>
          {pane.kind === "sftp" ? "SFTP · " : ""}
          {title}
        </span>
        {production && (
          <span className="badge badge--danger" title="Marked as a production server in its session">
            PRODUCTION
          </span>
        )}
        {tab.broadcast && pane.kind === "terminal" && <span className="badge badge--warn">BROADCAST</span>}
        {tab.zoomedPaneId === paneId && <span className="badge">ZOOM</span>}
        <span className="pane__actions">
          <button className="icon-btn" title="Split side by side (Prefix %)" disabled={!live} onClick={() => getApp().splitFocused("row", "terminal", paneId)}>
            <Icon name="splitRow" size={14} />
          </button>
          <button className="icon-btn" title='Split stacked (Prefix ")' disabled={!live} onClick={() => getApp().splitFocused("col", "terminal", paneId)}>
            <Icon name="splitCol" size={14} />
          </button>
          {pane.kind === "terminal" && !conn?.local && (
            <button className="icon-btn" title="Open SFTP beside (Prefix f)" disabled={!live} onClick={() => openSftp({ paneId })}>
              <Icon name="files" size={14} />
            </button>
          )}
          {multi && (
            <button className="icon-btn" title="Zoom (Prefix z)" onClick={() => {
              getApp().focusPane(paneId);
              getApp().toggleZoom(tab.id);
            }}>
              <Icon name={tab.zoomedPaneId === paneId ? "unzoom" : "zoom"} size={14} />
            </button>
          )}
          <button className="icon-btn" title="Close pane (Prefix x)" onClick={() => void closePaneAction(paneId)}>
            <Icon name="close" size={14} />
          </button>
        </span>
      </div>
      <div className="pane__body">
        {pane.kind === "terminal" ? (
          <TerminalPane paneId={paneId} focused={focused} visible={visible} />
        ) : (
          <SftpPane paneId={paneId} connId={pane.connId} gen={pane.gen} focused={focused} visible={visible} />
        )}
      </div>
    </div>
  );
}
