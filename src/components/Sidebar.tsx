import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { Folder, SessionProfile } from "../api";
import { openSessionEditor } from "../dialogs/SessionEditor";
import { openForwardManager } from "../dialogs/ForwardManager";
import { beginDrag, useDropTarget } from "../lib/dnd";
import { cls } from "../lib/util";
import { NotesPanel } from "../notes/NotesPanel";
import { type ConnState, getApp, useApp } from "../state/app";
import { connectAndOpen, disconnect, duplicateTab, forgetConnection, openSftp, reconnectAction } from "../state/connect";
import {
  deleteFolder,
  deleteSession,
  duplicateSession,
  isDescendant,
  loadStore,
  moveFolder,
  moveSession,
  newFolder,
  renameFolder,
} from "../state/sessions";
import { useSettings } from "../state/settings";
import { showMenu } from "../state/ui";
import { Icon } from "./Icon";

const COLLAPSE_KEY = "hiway.collapsedFolders";

type Item = { kind: "folder"; folder: Folder; depth: number; count: number } | { kind: "session"; session: SessionProfile; depth: number };

function loadCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "[]"));
  } catch {
    return new Set();
  }
}

function matches(s: SessionProfile, q: string) {
  return (
    s.name.toLowerCase().includes(q) ||
    s.host.toLowerCase().includes(q) ||
    s.username.toLowerCase().includes(q) ||
    `${s.username}@${s.host}`.toLowerCase().includes(q)
  );
}

export function Sidebar() {
  const folders = useApp((s) => s.folders);
  const sessions = useApp((s) => s.sessions);
  const loaded = useApp((s) => s.storeLoaded);
  const storeError = useApp((s) => s.storeError);
  const width = useSettings((s) => s.sidebarWidth);
  const [q, setQ] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  const [selected, setSelected] = useState<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed]));
  }, [collapsed]);

  const items = useMemo<Item[]>(() => {
    const query = q.trim().toLowerCase();
    const out: Item[] = [];
    const byParent = new Map<string | null, Folder[]>();
    const known = new Set(folders.map((f) => f.id));
    for (const f of folders) {
      const pid = f.parentId && known.has(f.parentId) ? f.parentId : null;
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid)!.push(f);
    }
    const sessByFolder = new Map<string | null, SessionProfile[]>();
    for (const s of sessions) {
      const fid = s.folderId && known.has(s.folderId) ? s.folderId : null;
      if (!sessByFolder.has(fid)) sessByFolder.set(fid, []);
      sessByFolder.get(fid)!.push(s);
    }
    const sortByName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, undefined, { numeric: true });
    const countIn = (fid: string): number =>
      (sessByFolder.get(fid)?.length ?? 0) + (byParent.get(fid) ?? []).reduce((a, f) => a + countIn(f.id), 0);
    const hasMatch = (fid: string): boolean =>
      (sessByFolder.get(fid) ?? []).some((s) => matches(s, query)) ||
      (byParent.get(fid) ?? []).some((f) => f.name.toLowerCase().includes(query) || hasMatch(f.id));

    const walk = (pid: string | null, depth: number, seen: Set<string>) => {
      for (const f of [...(byParent.get(pid) ?? [])].sort(sortByName)) {
        if (seen.has(f.id)) continue;
        const folderMatches = query && f.name.toLowerCase().includes(query);
        if (query && !folderMatches && !hasMatch(f.id)) continue;
        out.push({ kind: "folder", folder: f, depth, count: countIn(f.id) });
        if (query || !collapsed.has(f.id)) walk(f.id, depth + 1, new Set([...seen, f.id]));
      }
      for (const s of [...(sessByFolder.get(pid) ?? [])].sort(sortByName)) {
        if (query && !matches(s, query)) continue;
        out.push({ kind: "session", session: s, depth });
      }
    };
    walk(null, 0, new Set());
    return out;
  }, [folders, sessions, q, collapsed]);

  const toggle = (id: string) =>
    setCollapsed((c) => {
      const n = new Set(c);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const onKeyDown = (e: KeyboardEvent) => {
    const idx = items.findIndex((it) => (it.kind === "folder" ? it.folder.id : it.session.id) === selected);
    const it = items[idx];
    const sel = (i: number) => {
      const t = items[Math.max(0, Math.min(items.length - 1, i))];
      if (!t) return;
      const id = t.kind === "folder" ? t.folder.id : t.session.id;
      setSelected(id);
      treeRef.current?.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
    };
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        sel(idx + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        sel(idx - 1);
        break;
      case "ArrowRight":
        if (it?.kind === "folder" && collapsed.has(it.folder.id)) toggle(it.folder.id);
        break;
      case "ArrowLeft":
        if (it?.kind === "folder" && !collapsed.has(it.folder.id)) toggle(it.folder.id);
        break;
      case "Enter":
        e.preventDefault();
        if (it?.kind === "session") void connectAndOpen({ sessionId: it.session.id });
        else if (it?.kind === "folder") toggle(it.folder.id);
        break;
      case "F2":
        if (it?.kind === "session") openSessionEditor(it.session);
        else if (it?.kind === "folder") void renameFolder(it.folder.id);
        break;
      case "Delete":
        if (it?.kind === "session") void deleteSession(it.session.id);
        else if (it?.kind === "folder") void deleteFolder(it.folder.id);
        break;
    }
  };

  const root = useDropTarget({
    accept: (d) => d.type === "session" || d.type === "folder",
    onDrop: (d) => (d.type === "session" ? void moveSession(d.data.id, null) : void moveFolder(d.data.id, null)),
  });

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar__head">
        <span className="sidebar__title">Sessions</span>
        <button className="icon-btn" title="New session" onClick={() => openSessionEditor(null)}>
          <Icon name="plus" />
        </button>
        <button className="icon-btn" title="New folder" onClick={() => void newFolder(null)}>
          <Icon name="folderPlus" />
        </button>
        <button className="icon-btn" title="Hide sidebar" onClick={() => useSettings.getState().set({ sidebarCollapsed: true })}>
          <Icon name="sidebar" />
        </button>
      </div>
      <div className="sidebar__search">
        <Icon name="search" size={13} />
        <input
          className="input input--bare"
          placeholder="Filter sessions"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setQ("");
            if (e.key === "ArrowDown") {
              e.preventDefault();
              treeRef.current?.focus();
              const first = items[0];
              if (first) setSelected(first.kind === "folder" ? first.folder.id : first.session.id);
            }
            if (e.key === "Enter") {
              const first = items.find((i) => i.kind === "session");
              if (first && first.kind === "session") void connectAndOpen({ sessionId: first.session.id });
            }
          }}
        />
      </div>
      <div
        className={cls("tree", root.isOver && "tree--drop")}
        ref={treeRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        {...root.dropProps}
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget) return;
          showMenu(e, [
            { label: "New session…", onClick: () => openSessionEditor(null) },
            { label: "New folder…", onClick: () => void newFolder(null) },
            { separator: true },
            { label: "Reload sessions", onClick: () => void loadStore() },
          ]);
        }}
      >
        {!loaded && <div className="tree-empty">Loading…</div>}
        {storeError && (
          <div className="tree-error">
            Could not load sessions: {storeError}
            <button className="btn btn--sm" onClick={() => void loadStore()}>
              Retry
            </button>
          </div>
        )}
        {loaded && !storeError && !items.length && (
          <div className="tree-empty">
            {q ? (
              "No matching sessions"
            ) : (
              <>
                No saved sessions yet.
                <button className="btn btn--sm btn--primary" onClick={() => openSessionEditor(null)}>
                  New session
                </button>
              </>
            )}
          </div>
        )}
        {items.map((it) =>
          it.kind === "folder" ? (
            <FolderRow
              key={it.folder.id}
              folder={it.folder}
              depth={it.depth}
              count={it.count}
              open={!!q || !collapsed.has(it.folder.id)}
              selected={selected === it.folder.id}
              onSelect={() => setSelected(it.folder.id)}
              onToggle={() => toggle(it.folder.id)}
            />
          ) : (
            <SessionRow
              key={it.session.id}
              session={it.session}
              depth={it.depth}
              selected={selected === it.session.id}
              onSelect={() => setSelected(it.session.id)}
            />
          ),
        )}
      </div>
      <ConnectionsList />
      <NotesPanel />
    </aside>
  );
}

function FolderRow(props: {
  folder: Folder;
  depth: number;
  count: number;
  open: boolean;
  selected: boolean;
  onSelect: () => void;
  onToggle: () => void;
}) {
  const f = props.folder;
  const { dropProps, isOver } = useDropTarget({
    accept: (d) =>
      (d.type === "session" && getApp().sessions.find((s) => s.id === d.data.id)?.folderId !== f.id) ||
      (d.type === "folder" && d.data.id !== f.id && !isDescendant(getApp().folders, f.id, d.data.id)),
    onDrop: (d) => (d.type === "session" ? void moveSession(d.data.id, f.id) : void moveFolder(d.data.id, f.id)),
  });
  return (
    <div
      className={cls("tree-row", "tree-row--folder", props.selected && "tree-row--sel", isOver && "tree-row--drop")}
      style={{ paddingLeft: 6 + props.depth * 14 }}
      data-id={f.id}
      {...dropProps}
      onClick={() => {
        props.onSelect();
        props.onToggle();
      }}
      onPointerDown={(e) => beginDrag(e, { type: "folder", data: { id: f.id }, label: `📁 ${f.name}` })}
      onContextMenu={(e) => {
        props.onSelect();
        showMenu(e, [
          { label: "New session here…", onClick: () => openSessionEditor(null, f.id) },
          { label: "New subfolder…", onClick: () => void newFolder(f.id) },
          { separator: true },
          { label: "Rename…", shortcut: "F2", onClick: () => void renameFolder(f.id) },
          { label: "Move to top level", disabled: !f.parentId, onClick: () => void moveFolder(f.id, null) },
          { label: "Delete folder…", shortcut: "Del", danger: true, onClick: () => void deleteFolder(f.id) },
        ]);
      }}
    >
      <Icon name={props.open ? "chevronDown" : "chevronRight"} size={12} className="tree-chev" />
      <Icon name="folder" size={14} className="ic-dir" />
      <span className="tree-label">{f.name}</span>
      <span className="tree-count">{props.count}</span>
    </div>
  );
}

function SessionRow(props: { session: SessionProfile; depth: number; selected: boolean; onSelect: () => void }) {
  const s = props.session;
  const connected = useApp((st) => Object.values(st.connections).some((c) => c.sessionId === s.id && c.status === "connected"));
  // dropping onto a session moves the dragged item into that session's folder
  const target = s.folderId ?? null;
  const { dropProps, isOver } = useDropTarget({
    accept: (d) =>
      (d.type === "session" && d.data.id !== s.id && (getApp().sessions.find((x) => x.id === d.data.id)?.folderId ?? null) !== target) ||
      (d.type === "folder" && d.data.id !== target && (!target || !isDescendant(getApp().folders, target, d.data.id))),
    onDrop: (d) => (d.type === "session" ? void moveSession(d.data.id, target) : void moveFolder(d.data.id, target)),
  });
  return (
    <div
      className={cls("tree-row", props.selected && "tree-row--sel", isOver && "tree-row--drop")}
      style={{ paddingLeft: 6 + props.depth * 14 + 14 }}
      data-id={s.id}
      {...dropProps}
      title={`${s.username ? s.username + "@" : ""}${s.host}:${s.port}  (double-click or Enter to connect)`}
      onClick={props.onSelect}
      onDoubleClick={() => void connectAndOpen({ sessionId: s.id })}
      onPointerDown={(e) => beginDrag(e, { type: "session", data: { id: s.id }, label: s.name || s.host })}
      onContextMenu={(e) => {
        props.onSelect();
        showMenu(e, [
          { label: "Connect", shortcut: "Enter", onClick: () => void connectAndOpen({ sessionId: s.id }) },
          { label: "Connect with SFTP", onClick: () => void connectAndOpen({ sessionId: s.id }, "sftp") },
          { separator: true },
          { label: "Edit…", shortcut: "F2", onClick: () => openSessionEditor(s) },
          { label: "Duplicate", onClick: () => void duplicateSession(s.id) },
          { label: "Move to top level", disabled: !s.folderId, onClick: () => void moveSession(s.id, null) },
          { label: "Delete…", shortcut: "Del", danger: true, onClick: () => void deleteSession(s.id) },
        ]);
      }}
    >
      <span className="color-dot" style={{ background: s.colorTag || "transparent", borderColor: s.colorTag || "var(--border-strong)" }} />
      <span className="tree-label">{s.name || s.host || "(unnamed)"}</span>
      {s.production && (
        <span className="badge badge--danger" title="Production server: asks before pasting or broadcasting">
          PROD
        </span>
      )}
      {connected && <span className="dot dot--ok" title="Connected" />}
      <span className="tree-host">{s.host}</span>
    </div>
  );
}

function ConnectionsList() {
  const conns = useApp((s) => s.connections);
  const panes = useApp((s) => s.panes);
  const list = Object.values(conns)
    .filter((c) => !c.local)
    .sort((a, b) => a.connectedAt - b.connectedAt);
  const [open, setOpen] = useState(true);
  if (!list.length) return null;
  const paneCount = (c: ConnState) => Object.values(panes).filter((p) => p.connId === c.connId).length;
  return (
    <div className="conns">
      <div className="conns__head" onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={12} />
        <span>Connections</span>
        <span className="tree-count">{list.length}</span>
      </div>
      {open &&
        list.map((c) => (
          <div
            key={c.connId}
            className="conn-row"
            title={c.reason ? `${c.label} — ${c.reason}` : c.label}
            onDoubleClick={() => (c.status === "connected" ? duplicateTab(c.connId) : reconnectAction(c.connId))}
            onContextMenu={(e) =>
              showMenu(e, [
                { label: "New terminal tab", disabled: c.status !== "connected", onClick: () => duplicateTab(c.connId) },
                { label: "Open SFTP tab", disabled: c.status !== "connected", onClick: () => openSftp({ connId: c.connId, newTab: true }) },
                { label: "Port forwarding…", disabled: c.status !== "connected", onClick: () => openForwardManager(c.connId) },
                ...(c.profile && !c.sessionId
                  ? [{ label: "Save as session…", onClick: () => openSessionEditor({ ...c.profile!, name: c.profile!.name || c.label }, undefined, true) }]
                  : []),
                { separator: true },
                c.status === "connected"
                  ? { label: "Disconnect", danger: true, onClick: () => void disconnect(c.connId) }
                  : { label: "Reconnect", onClick: () => reconnectAction(c.connId) },
                { label: "Close & forget", danger: true, onClick: () => void forgetConnection(c.connId) },
              ])
            }
          >
            <span className={cls("dot", c.status === "connected" ? "dot--ok" : c.status === "reconnecting" ? "dot--busy" : c.lazy ? "dot--off" : "dot--bad")} />
            <span className="tree-label">{c.label}</span>
            <span className="tree-count" title="Open panes">
              {paneCount(c)}
            </span>
            {c.status === "connected" ? (
              <button className="icon-btn" title="Disconnect" onClick={() => void disconnect(c.connId)}>
                <Icon name="unplug" size={13} />
              </button>
            ) : (
              <button className="icon-btn" title="Reconnect" onClick={() => reconnectAction(c.connId)}>
                <Icon name="plug" size={13} />
              </button>
            )}
          </div>
        ))}
    </div>
  );
}
