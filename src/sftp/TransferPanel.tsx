import { useState } from "react";
import { Icon } from "../components/Icon";
import { cls, formatBytes, formatDuration } from "../lib/util";
import { cancelTransfer, clearFinished, useTransfers } from "./transfers";

export function TransferPanel({ paneId }: { paneId: string }) {
  const items = useTransfers((s) => s.items).filter((t) => t.paneId === paneId);
  const [collapsed, setCollapsed] = useState(false);
  const active = items.filter((t) => t.status === "running" || t.status === "queued").length;
  if (!items.length) return null;
  return (
    <div className={cls("xfer", collapsed && "xfer--collapsed")}>
      <div className="xfer-head">
        <button className="icon-btn" onClick={() => setCollapsed(!collapsed)} title={collapsed ? "Expand" : "Collapse"}>
          <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={13} />
        </button>
        <span className="xfer-title">
          Transfers {active > 0 ? `· ${active} active` : ""} · {items.length} total
        </span>
        <button className="btn btn--sm btn--ghost" onClick={() => clearFinished(paneId)}>
          Clear finished
        </button>
      </div>
      {!collapsed && (
        <div className="xfer-list">
          {items.map((t) => {
            const pct = t.total > 0 ? Math.min(100, (t.bytes / t.total) * 100) : t.status === "done" ? 100 : 0;
            const eta = t.speed > 0 && t.total > 0 ? (t.total - t.bytes) / t.speed : NaN;
            return (
              <div key={t.id} className={cls("xfer-row", `xfer-row--${t.status}`)}>
                <Icon name={t.dir === "down" ? "download" : "upload"} size={13} />
                <div className="xfer-main">
                  <div className="xfer-line">
                    <span className="xfer-name" title={`${t.src} → ${t.dst}`}>
                      {t.name}
                    </span>
                    <span className="xfer-meta">
                      {t.status === "running" && (
                        <>
                          {formatBytes(t.bytes)}
                          {t.total > 0 && ` / ${formatBytes(t.total)}`} · {formatBytes(t.speed)}/s · ETA {formatDuration(eta)}
                        </>
                      )}
                      {t.status === "queued" && "queued"}
                      {t.status === "done" && `done · ${formatBytes(t.total || t.bytes)}`}
                      {t.status === "cancelled" && "cancelled"}
                      {t.status === "error" && <span className="text-danger" title={t.error}>failed: {t.error}</span>}
                    </span>
                  </div>
                  <div className="progress">
                    <div className="progress__bar" style={{ width: `${pct}%` }} />
                  </div>
                  {t.status === "running" && t.currentFile && t.currentFile !== t.name && (
                    <div className="xfer-file" title={t.currentFile}>
                      {t.currentFile}
                    </div>
                  )}
                </div>
                {(t.status === "running" || t.status === "queued") && (
                  <button className="icon-btn" title="Cancel" onClick={() => cancelTransfer(t.id)}>
                    <Icon name="close" size={13} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
