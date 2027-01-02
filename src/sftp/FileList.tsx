import { type ClipboardEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { FileEntry } from "../api";
import { Icon } from "../components/Icon";
import { type DragPayload, beginDrag, useDropTarget } from "../lib/dnd";
import { cls, formatBytes, formatMtime } from "../lib/util";
import { type MenuItem, anyModalOpen, showMenu } from "../state/ui";
import { crumbs, displayName } from "./paths";
import type { Browser } from "./useBrowser";
import { onScrollbar, useMarquee } from "./useMarquee";

export type Side = "local" | "remote";
type SortKey = "name" | "size" | "mtime" | "permissions" | "owner" | "group";

export interface FilesDragData {
  paneId: string;
  side: Side;
  entries: FileEntry[];
}

/** What dragging a row does. By its icon or name, or anywhere on a selected row: drags the files.
 * From the rest of the row, or with Shift: a selection box (useMarquee). */
function dragsFiles(ev: PointerEvent, selected: boolean) {
  return !ev.shiftKey && (selected || !!(ev.target as HTMLElement).closest(".ic-dir, .ic-file, .fl-name, .fl-link"));
}

export interface FileListProps {
  side: Side;
  paneId: string;
  title: ReactNode;
  browser: Browser;
  parentOf: (p: string) => string | null;
  drives?: string[];
  onHome: () => void;
  onOpenFile: (e: FileEntry) => void;
  onDropFiles: (data: FilesDragData, destDir: string) => void;
  menuFor: (selected: FileEntry[]) => MenuItem[];
  onDelete?: (sel: FileEntry[]) => void;
  onRename?: (e: FileEntry) => void;
  onMkdir?: () => void;
  onNewFile?: () => void;
  transferLabel: string;
  onTransfer: (sel: FileEntry[]) => void;
  /** transfer to the other side, then delete the originals (F6) */
  onMove?: (sel: FileEntry[]) => void;
  dropAttr?: Record<string, string>;
  /** extra toolbar buttons, shown before the transfer button */
  tools?: ReactNode;
  /** Properties (Alt+Enter): the selection, or [] for the folder shown */
  onProperties?: (sel: FileEntry[]) => void;
  /** show the Owner and Group columns */
  owners?: boolean;
  /** select this entry, scroll to it and put the keyboard in the list (e.g. after a rename);
   * `seq` changes with each request */
  reveal?: { path: string; seq: number } | null;
}

export function FileList(p: FileListProps) {
  const { browser, side, paneId } = p;
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: "name", asc: true });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [pathInput, setPathInput] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => {
    const dir = sort.asc ? 1 : -1;
    const arr = [...browser.entries];
    arr.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let r = 0;
      switch (sort.key) {
        case "size":
          r = a.size - b.size;
          break;
        case "mtime":
          r = (a.mtime ?? 0) - (b.mtime ?? 0);
          break;
        case "permissions":
          r = a.permissions.localeCompare(b.permissions);
          break;
        case "owner":
          r = (a.owner ?? "").localeCompare(b.owner ?? "", undefined, { numeric: true });
          break;
        case "group":
          r = (a.group ?? "").localeCompare(b.group ?? "", undefined, { numeric: true });
          break;
      }
      if (r === 0) r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      return r * dir;
    });
    return arr;
  }, [browser.entries, sort]);

  // clear selection when directory changes. Coming out of a folder (Up, Back…) puts the cursor
  // (not the selection, so F5 still refreshes) on the folder you were in, like Explorer.
  const prevPath = useRef("");
  useEffect(() => {
    const from = prevPath.current;
    prevPath.current = browser.path;
    let child: string | null = null;
    if (from && browser.path) {
      let c = from;
      let up = p.parentOf(c);
      while (up != null && up !== browser.path) {
        c = up;
        up = p.parentOf(c);
      }
      if (up != null) child = c;
    }
    const hit = child != null ? browser.entries.find((r) => r.path === child) : undefined;
    marquee.stop();
    setSelected(new Set());
    setCursor(hit?.path ?? null);
    setAnchor(hit?.path ?? null);
    if (hit) scrollToRow(hit);
  }, [browser.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // a reveal request (after a rename: the entry under its new name, or the old one if the
  // rename was cancelled or failed)
  useEffect(() => {
    const want = p.reveal?.path;
    if (!want) return;
    const hit = rows.find((r) => r.path === want);
    if (hit) {
      setSelected(new Set([hit.path]));
      setCursor(hit.path);
      setAnchor(hit.path);
      scrollToRow(hit);
    }
    if (!anyModalOpen()) listRef.current?.focus({ preventScroll: true });
  }, [p.reveal?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const parent = browser.path ? p.parentOf(browser.path) : null;
  // only rows on screen count: while another folder loads (list blanked) a selection from the
  // folder before must not reach Delete / F5 / F6 or the status line
  const selRows = useMemo(() => rows.filter((r) => selected.has(r.path)), [rows, selected]);

  const marquee = useMarquee({
    list: listRef,
    rows,
    selected,
    cursor,
    anchor,
    onSelect: (sel, cur, from) => {
      setSelected(sel);
      if (cur) setCursor(cur);
      if (from) setAnchor(from);
    },
  });

  const open = (e: FileEntry) => {
    if (e.isDir) void browser.navigate(e.path);
    else p.onOpenFile(e);
  };

  const clickRow = (ev: MouseEvent, e: FileEntry) => {
    listRef.current?.focus();
    if (ev.shiftKey && anchor) {
      const a = rows.findIndex((r) => r.path === anchor);
      const b = rows.findIndex((r) => r.path === e.path);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      const s = new Set(ev.ctrlKey ? selected : []);
      rows.slice(lo, hi + 1).forEach((r) => s.add(r.path));
      setSelected(s);
    } else if (ev.ctrlKey || ev.metaKey) {
      const s = new Set(selected);
      if (s.has(e.path)) s.delete(e.path);
      else s.add(e.path);
      setSelected(s);
      setAnchor(e.path);
    } else {
      setSelected(new Set([e.path]));
      setAnchor(e.path);
    }
    setCursor(e.path);
  };

  const contextRow = (ev: MouseEvent, e: FileEntry | null) => {
    ev.preventDefault();
    ev.stopPropagation();
    let sel: FileEntry[] = [];
    if (e) {
      if (!selected.has(e.path)) {
        setSelected(new Set([e.path]));
        setAnchor(e.path);
        setCursor(e.path);
        sel = [e];
      } else sel = selRows;
    } else {
      setSelected(new Set());
    }
    showMenu(ev, p.menuFor(sel));
  };

  const scrollToRow = (r: FileEntry) =>
    listRef.current?.querySelector(`[data-path="${CSS.escape(r.path)}"]`)?.scrollIntoView({ block: "nearest" });

  // ── type to select, like Windows Explorer: "c" → first item starting with c ("config"),
  // "st" typed quickly → "storage"; the same letter again → the next item starting with it ──
  const typed = useRef({ text: "", at: 0 });
  const typeSelect = (ch: string) => {
    const now = Date.now();
    const t = typed.current;
    t.text = now - t.at < 1000 ? t.text + ch : ch;
    t.at = now;
    const n = rows.length;
    if (!n) return;
    const q = t.text.toLocaleLowerCase();
    const cur = cursor ? rows.findIndex((r) => r.path === cursor) : -1;
    const find = (needle: string, from: number) => {
      for (let k = 0; k < n; k++) {
        const r = rows[(((from + k) % n) + n) % n];
        if (displayName(r.name).toLocaleLowerCase().startsWith(needle)) return r;
      }
      return undefined;
    };
    let hit: FileEntry | undefined;
    if (q.length === 1) hit = find(q, cur + 1); // a new search moves on from the current item
    else {
      hit = find(q, Math.max(cur, 0)); // a longer prefix may still be the current item
      if (!hit && [...q].every((c) => c === q[0])) hit = find(q[0], cur + 1); // "ccc": cycle the c's
    }
    if (!hit) return;
    setCursor(hit.path);
    setSelected(new Set([hit.path]));
    setAnchor(hit.path);
    scrollToRow(hit);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (editing) return;
    if (ev.altKey && ev.key.startsWith("Arrow")) return; // folder history: the handler on .fl below
    const idx = cursor ? rows.findIndex((r) => r.path === cursor) : -1;
    const moveTo = (i: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
      if (!r) return;
      setCursor(r.path);
      if (ev.shiftKey && anchor) {
        const a = rows.findIndex((x) => x.path === anchor);
        const b = rows.indexOf(r);
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSelected(new Set(rows.slice(lo, hi + 1).map((x) => x.path)));
      } else {
        setSelected(new Set([r.path]));
        setAnchor(r.path);
      }
      scrollToRow(r);
    };
    // a printable key (no Ctrl / Alt) types into the search; space only once a search is going
    if (ev.key.length === 1 && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (ev.key !== " " || Date.now() - typed.current.at < 1000) {
        ev.preventDefault();
        typeSelect(ev.key);
        return;
      }
    }
    switch (ev.key) {
      case "ArrowDown":
        ev.preventDefault();
        moveTo(idx + 1);
        break;
      case "ArrowUp":
        ev.preventDefault();
        moveTo(idx - 1);
        break;
      case "Home":
        ev.preventDefault();
        moveTo(0);
        break;
      case "End":
        ev.preventDefault();
        moveTo(rows.length - 1);
        break;
      case "Enter": {
        ev.preventDefault();
        if (ev.altKey) {
          // Alt+Enter: Properties of the selection (nothing selected: of this folder)
          if (!ev.ctrlKey && !ev.shiftKey && !ev.metaKey && browser.path) p.onProperties?.(selRows);
          break;
        }
        const r = rows[idx];
        if (r) open(r);
        break;
      }
      case "Backspace":
        ev.preventDefault();
        if (parent) void browser.navigate(parent);
        break;
      case "Delete":
        if (p.onDelete && selRows.length) {
          ev.preventDefault();
          p.onDelete(selRows);
        }
        break;
      case "F2":
        if (p.onRename && rows[idx]) {
          ev.preventDefault();
          p.onRename(rows[idx]);
        }
        break;
      // WinSCP Commander keys: F5 copies the selection to the other side (or refreshes when
      // nothing is selected), F6 moves it
      case "F5":
        ev.preventDefault();
        if (selRows.length) p.onTransfer(selRows);
        else void browser.refresh();
        break;
      case "F6":
        ev.preventDefault();
        if (selRows.length && p.onMove) p.onMove(selRows);
        break;
      case "a":
        if (ev.ctrlKey || ev.metaKey) {
          ev.preventDefault();
          setSelected(new Set(rows.map((r) => r.path)));
        }
        break;
      case "l":
        if (ev.ctrlKey) {
          ev.preventDefault();
          startEdit();
        }
        break;
    }
  };

  // ── path bar: click it (or Ctrl+L), then paste a path, or type one and press Enter ──
  const editStarted = useRef(0);
  const startEdit = () => {
    editStarted.current = Date.now();
    setPathInput(browser.path);
    setEditing(true);
  };
  const endEdit = () => {
    setEditing(false);
    listRef.current?.focus({ preventScroll: true });
  };
  const goTyped = (text = pathInput) => {
    endEdit();
    // Explorer's "Copy as path" puts the path in quotes
    const to = text.trim().replace(/^"(.*)"$/, "$1").trim();
    if (to) void browser.navigate(to);
  };
  /** A pasted path opens right away. A piece pasted into a path being typed (or several lines)
   * is left in the field, to finish and confirm with Enter. */
  const onPathPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text/plain").trim();
    const { selectionStart, selectionEnd, value } = e.currentTarget;
    const replacesAll = selectionStart === 0 && selectionEnd === value.length;
    if (!text || /[\r\n]/.test(text) || !replacesAll) return;
    e.preventDefault();
    goTyped(text);
  };

  const { dropProps, isOver } = useDropTarget({
    accept: (d: DragPayload) => d.type === "files" && d.data.paneId === paneId && d.data.side !== side && !!browser.path,
    onDrop: (d) => p.onDropFiles(d.data as FilesDragData, browser.path),
  });

  const sortBtn = (key: SortKey, label: string, className: string) => (
    <div
      className={cls("fl-th", className, sort.key === key && "fl-th--active")}
      onClick={() => setSort((s) => ({ key, asc: s.key === key ? !s.asc : true }))}
    >
      {label}
      {sort.key === key && <span className="fl-sort">{sort.asc ? "▲" : "▼"}</span>}
    </div>
  );

  return (
    <div
      className={cls("fl", isOver && "fl--drop", p.owners && "fl--owners")}
      {...dropProps}
      {...p.dropAttr}
      // claims Alt+Up / Left / Right from the global "move focus between panes" (keybindings.ts)
      data-file-list=""
      data-side={side}
      // keys for this side wherever the focus is in it (list, toolbar, headers…)
      onKeyDown={(ev) => {
        if ((ev.target as HTMLElement).closest("input, textarea, select")) return;
        // Ctrl+R: refresh
        if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && ev.code === "KeyR") {
          ev.preventDefault();
          void browser.refresh();
        }
        // F7: new folder, like WinSCP (always claimed: in a webview F7 is caret browsing); with Shift: new file
        if (ev.key === "F7" && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
          ev.preventDefault();
          if (browser.path && !ev.repeat) (ev.shiftKey ? p.onNewFile : p.onMkdir)?.();
        }
        // like a browser: Alt+Up the parent folder, Alt+Left / Alt+Right back / forward
        if (ev.altKey && !ev.ctrlKey && !ev.shiftKey && !ev.metaKey) {
          if (ev.key === "ArrowUp") {
            ev.preventDefault();
            if (parent) void browser.navigate(parent);
          } else if (ev.key === "ArrowLeft") {
            ev.preventDefault();
            void browser.back();
          } else if (ev.key === "ArrowRight") {
            ev.preventDefault();
            void browser.forward();
          }
        }
      }}
      // clicking a non-interactive spot (column headers, status line…) makes this the active side
      onMouseDown={(ev) => {
        // (not the path bar: a click there opens its text field, which takes the focus)
        if (!(ev.target as HTMLElement).closest("input, textarea, select, button, [tabindex], .fl-path")) {
          requestAnimationFrame(() => listRef.current?.focus({ preventScroll: true }));
        }
      }}
    >
      <div className="fl-toolbar">
        <span className="fl-title">{p.title}</span>
        {p.drives && p.drives.length > 1 && (
          <select
            className="input input--sm fl-drives"
            value={p.drives.find((d) => browser.path.toUpperCase().startsWith(d.toUpperCase().replace(/[\\/]$/, ""))) ?? ""}
            onChange={(e) => void browser.navigate(e.target.value)}
            title="Drive"
          >
            <option value="" disabled>
              Drive
            </option>
            {p.drives.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}
        <button className="icon-btn" title="Up (Alt+↑ or Backspace)" disabled={!parent} onClick={() => parent && void browser.navigate(parent)}>
          <Icon name="up" size={14} />
        </button>
        <button className="icon-btn" title="Home" onClick={p.onHome}>
          <Icon name="home" size={14} />
        </button>
        <button className="icon-btn" title="Refresh (Ctrl+R, or F5 with nothing selected)" onClick={() => void browser.refresh()}>
          <Icon name="refresh" size={14} />
        </button>
        {p.onMkdir && (
          <button className="icon-btn" title="New folder (F7)" onClick={p.onMkdir} disabled={!browser.path}>
            <Icon name="folderPlus" size={14} />
          </button>
        )}
        {p.tools}
        <button
          className="btn btn--sm fl-transfer"
          disabled={!selRows.length}
          onClick={() => p.onTransfer(selRows)}
          title={`${p.transferLabel} (F5)`}
        >
          <Icon name={side === "local" ? "upload" : "download"} size={13} /> <span className="fl-transfer__label">{p.transferLabel}</span>
        </button>
      </div>
      <div
        className={cls("fl-path", !editing && "fl-path--idle")}
        onClick={editing ? undefined : startEdit}
        // the thin edge around the text field: keep typing
        onMouseDown={(e) => {
          if (editing && e.target === e.currentTarget) e.preventDefault();
        }}
        title={editing ? undefined : "Click (or Ctrl+L), then paste a path to go there, or type one and press Enter"}
      >
        {editing ? (
          <input
            className="input input--sm mono"
            autoFocus
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            onPaste={onPathPaste}
            // all selected, so a paste replaces the path
            onFocus={(e) => e.target.select()}
            // the second click of a double-click must not undo that selection
            onMouseDown={(e) => {
              if (Date.now() - editStarted.current < 400) e.preventDefault();
            }}
            // still the active element: the whole window lost the focus (switching to another
            // app to copy the path), so keep the field open
            onBlur={(e) => {
              if (document.activeElement !== e.target) setEditing(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                goTyped();
              } else if (e.key === "Escape") {
                e.stopPropagation();
                endEdit();
              }
            }}
            spellCheck={false}
          />
        ) : (
          <div className="crumbs">
            {crumbs(browser.path, side === "local").map((c, i, all) => (
              <span key={c.path} className="crumb-wrap">
                {i > 0 && <span className="crumb-sep">›</span>}
                {i < all.length - 1 ? (
                  <button
                    className="crumb"
                    title={`Go to ${displayName(c.path)}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      // this button is gone once its folder is the one shown
                      listRef.current?.focus({ preventScroll: true });
                      void browser.navigate(c.path);
                    }}
                  >
                    {c.label}
                  </button>
                ) : (
                  // the folder shown: nowhere to go, so a click edits the path like the rest of the bar
                  <span className="crumb crumb--here">{c.label}</span>
                )}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="fl-head">
        {sortBtn("name", "Name", "fl-c-name")}
        {sortBtn("size", "Size", "fl-c-size")}
        {sortBtn("mtime", "Modified", "fl-c-mtime")}
        {sortBtn("permissions", "Perms", "fl-c-perm")}
        {p.owners && sortBtn("owner", "Owner", "fl-c-owner")}
        {p.owners && sortBtn("group", "Group", "fl-c-group")}
      </div>
      <div
        className="fl-body"
        ref={listRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => contextRow(e, null)}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !onScrollbar(e, e.currentTarget)) setSelected(new Set());
        }}
        onPointerDown={(e) => {
          const t = e.target as HTMLElement;
          const row = t.closest<HTMLElement>("[data-path]");
          if (t.closest("button") || (row && dragsFiles(e, selected.has(row.dataset.path!)))) return;
          marquee.begin(e);
        }}
      >
        <div ref={marquee.box} className="fl-marquee" />
        {browser.error && (
          <div className="fl-error">
            <span>{browser.error}</span>
            <button className="btn btn--sm" onClick={() => void browser.refresh()}>
              Retry
            </button>
          </div>
        )}
        {parent && !browser.switching && (
          <div className="fl-row fl-row--parent" onDoubleClick={() => void browser.navigate(parent)}>
            <div className="fl-c-name">
              <Icon name="up" size={14} /> ..
            </div>
          </div>
        )}
        {rows.map((e) => (
          <Row
            key={e.path}
            entry={e}
            selected={selected.has(e.path)}
            cursor={cursor === e.path}
            side={side}
            paneId={paneId}
            onClick={(ev) => clickRow(ev, e)}
            onDoubleClick={() => open(e)}
            onContextMenu={(ev) => contextRow(ev, e)}
            dragEntries={() => (selected.has(e.path) ? selRows : [e])}
            onDropFiles={p.onDropFiles}
            owners={p.owners}
          />
        ))}
        {!rows.length && !browser.loading && !browser.error && browser.path && <div className="fl-empty">Empty folder</div>}
        {browser.loading && <div className={cls("fl-loading", browser.switching && "fl-loading--late")}>Loading…</div>}
      </div>
      <div className="fl-status">
        {rows.length} item{rows.length === 1 ? "" : "s"}
        {selRows.length > 0 &&
          ` · ${selRows.length} selected (${formatBytes(selRows.reduce((a, b) => a + (b.isDir ? 0 : b.size), 0))})`}
      </div>
    </div>
  );
}

function Row(props: {
  entry: FileEntry;
  selected: boolean;
  cursor: boolean;
  side: Side;
  paneId: string;
  onClick: (e: MouseEvent) => void;
  onDoubleClick: () => void;
  onContextMenu: (e: MouseEvent) => void;
  dragEntries: () => FileEntry[];
  onDropFiles: (data: FilesDragData, destDir: string) => void;
  owners?: boolean;
}) {
  const e = props.entry;
  const { dropProps, isOver } = useDropTarget({
    accept: (d) => e.isDir && d.type === "files" && d.data.paneId === props.paneId && d.data.side !== props.side,
    onDrop: (d) => props.onDropFiles(d.data as FilesDragData, e.path),
  });
  return (
    <div
      className={cls("fl-row", props.selected && "fl-row--sel", props.cursor && "fl-row--cursor", isOver && "fl-row--drop")}
      data-path={e.path}
      {...dropProps}
      onClick={props.onClick}
      onDoubleClick={props.onDoubleClick}
      onContextMenu={props.onContextMenu}
      onPointerDown={(ev) => {
        if (!dragsFiles(ev, props.selected)) return;
        beginDrag(ev, () => {
          const entries = props.dragEntries();
          return {
            type: "files",
            data: { paneId: props.paneId, side: props.side, entries } satisfies FilesDragData,
            label: entries.length === 1 ? entries[0].name : `${entries.length} items`,
          };
        });
      }}
    >
      <div className="fl-c-name" title={displayName(e.name)}>
        <Icon name={e.isDir ? "folder" : "file"} size={14} className={e.isDir ? "ic-dir" : "ic-file"} />
        <span className="fl-name">{displayName(e.name)}</span>
        {e.isSymlink && <span className="fl-link">↪</span>}
      </div>
      <div className="fl-c-size">{e.isDir ? "" : formatBytes(e.size)}</div>
      <div className="fl-c-mtime">{formatMtime(e.mtime)}</div>
      <div className="fl-c-perm mono">{e.permissions}</div>
      {props.owners && (
        <div className="fl-c-owner" title={e.uid != null ? `${displayName(e.owner ?? "")} (uid ${e.uid})` : undefined}>
          {displayName(e.owner ?? "")}
        </div>
      )}
      {props.owners && (
        <div className="fl-c-group" title={e.gid != null ? `${displayName(e.group ?? "")} (gid ${e.gid})` : undefined}>
          {displayName(e.group ?? "")}
        </div>
      )}
    </div>
  );
}
