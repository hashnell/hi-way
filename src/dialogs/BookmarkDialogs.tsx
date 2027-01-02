import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { activeGroup, arrowDir, ctrlTabDir, GroupTabs, stepGroup } from "../components/GroupTabs";
import { Icon } from "../components/Icon";
import { type Bookmark, getBookmarks, groupBookmarks, useBookmarks } from "../state/bookmarks";
import { type MenuItem, openModal } from "../state/ui";
import { confirmDialog, Modal } from "./Modal";

/** What the SFTP pane that opened the dialog is currently showing, and how to jump it somewhere. */
export interface BookmarkContext {
  localPath: string;
  remotePath: string;
  go: (b: Bookmark) => void;
}

function BookmarkForm({ initial, ctx, done }: { initial: Partial<Bookmark>; ctx?: BookmarkContext; done: (saved: Partial<Bookmark> | null) => void }) {
  const groups = [...new Set(useBookmarks((s) => s.bookmarks).map((b) => b.group).filter(Boolean))];
  const [b, setB] = useState({ name: "", group: "", local: "", remote: "", ...initial });
  const [err, setErr] = useState<string | null>(null);
  const up = (patch: Partial<Bookmark>) => {
    setB((x) => ({ ...x, ...patch }));
    setErr(null);
  };

  const submit = () => {
    if (!b.name.trim()) return setErr("Name required");
    if (!b.local.trim() && !b.remote.trim()) return setErr("Enter a local or a remote directory (or both)");
    getBookmarks().save(b);
    done(b);
  };

  const pathField = (key: "local" | "remote", label: string, current: string | undefined, placeholder: string) => (
    <label className="field field--wide">
      <span className="field__label">{label}</span>
      <div className="input-row">
        <input className="input mono" value={b[key]} placeholder={placeholder} onChange={(e) => up({ [key]: e.target.value })} spellCheck={false} />
        {current && (
          <button type="button" className="btn btn--sm" title={current} onClick={() => up({ [key]: current })}>
            Current
          </button>
        )}
      </div>
    </label>
  );

  return (
    <Modal
      title={initial.id ? "Edit bookmark" : "New bookmark"}
      onClose={() => done(null)}
      width={520}
      footer={
        <>
          <button className="btn" onClick={() => done(null)}>
            Cancel
          </button>
          <button className="btn btn--primary" onClick={submit}>
            Save
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span className="field__label">Name</span>
          <input className="input" value={b.name} onChange={(e) => up({ name: e.target.value })} spellCheck={false} />
        </label>
        <label className="field">
          <span className="field__label">Group (optional)</span>
          <input className="input" list="bm-groups" value={b.group} onChange={(e) => up({ group: e.target.value })} spellCheck={false} />
          <datalist id="bm-groups">
            {groups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </label>
        {pathField("local", "Local directory", ctx?.localPath, "leave empty to keep the local side where it is")}
        {pathField("remote", "Remote directory", ctx?.remotePath, "leave empty to keep the remote side where it is")}
        <button type="submit" hidden />
      </form>
      <div className="hint">Bookmarks are global: the remote directory is opened on whichever server the SFTP pane is connected to.</div>
      {err && <div className="form-error">{err}</div>}
    </Modal>
  );
}

/** Opens the add / edit form. Resolves to what was saved, or null if it was cancelled. */
export function editBookmark(initial: Partial<Bookmark>, ctx?: BookmarkContext): Promise<Partial<Bookmark> | null> {
  return new Promise((resolve) => {
    openModal(
      (close) => (
        <BookmarkForm
          initial={initial}
          ctx={ctx}
          done={(saved) => {
            close();
            resolve(saved);
          }}
        />
      ),
      () => resolve(null),
    );
  });
}

/** Suggested bookmark for what the pane shows now: named after the remote (or local) folder. */
export function bookmarkFromCurrent(ctx: BookmarkContext): Partial<Bookmark> {
  const last = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
  return { name: ctx.remotePath ? last(ctx.remotePath) : last(ctx.localPath), local: ctx.localPath, remote: ctx.remotePath };
}

/** The group tab last open, for the next time the dialog opens (this run only: group names belong in the vault). */
let lastTab = "";

function BookmarkManager({ ctx, close }: { ctx?: BookmarkContext; close: () => void }) {
  const bookmarks = useBookmarks((s) => s.bookmarks);
  const { remove, move } = getBookmarks();
  const [tab, setTab] = useState(lastTab);
  const tabbar = useRef<HTMLDivElement>(null);

  const tabs = groupBookmarks(bookmarks);
  const active = activeGroup(tabs, tab);
  const showTabs = tabs.length > 1 || !!active;
  const shown = tabs.find((t) => t.group === active)?.items ?? [];

  // Keeps the keyboard in the dialog: the button that had it may be gone, or was under a form.
  // An effect, so that it runs once the tab to focus is the active one on screen.
  const [focusReq, setFocusReq] = useState(0);
  const focusTabs = () => setFocusReq((n) => n + 1);
  useEffect(() => {
    if (focusReq) tabbar.current?.querySelector<HTMLElement>(".tab--active")?.focus();
  }, [focusReq]);

  const openTab = (group: string) => {
    lastTab = group;
    setTab(group);
    focusTabs();
  };

  const onKey = (e: KeyboardEvent) => {
    const dir = ctrlTabDir(e) || arrowDir(e);
    if (!dir) return;
    e.preventDefault();
    openTab(stepGroup(tabs, active, dir));
  };

  /** Add / edit, then show the tab the bookmark ended up in. */
  const edit = async (initial: Partial<Bookmark>) => {
    const saved = await editBookmark(initial, ctx);
    if (saved) openTab((saved.group ?? "").trim());
    else focusTabs();
  };

  const del = async (b: Bookmark) => {
    const ok = await confirmDialog({
      title: "Delete bookmark?",
      message: (
        <>
          Delete the bookmark <code>{b.name}</code>? Only the bookmark is removed — no files are touched.
        </>
      ),
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) remove(b.id);
    focusTabs();
  };

  return (
    <Modal
      title="SFTP bookmarks"
      onClose={close}
      onKeyDown={onKey}
      width={760}
      footer={
        <>
          <button className="btn" style={{ marginRight: "auto" }} onClick={() => void edit({ ...(ctx && bookmarkFromCurrent(ctx)), group: active })}>
            <Icon name="plus" size={13} /> Add…
          </button>
          <button className="btn" onClick={close}>
            Close
          </button>
        </>
      }
    >
      {showTabs && <GroupTabs ref={tabbar} tabs={tabs.map(({ group, items }) => ({ group, count: items.length }))} active={active} onOpen={openTab} />}
      <div className="entry-scroll">
        <table className="table bm-table table--compact">
          <thead>
            <tr>
              <th>Name</th>
              <th>Local directory</th>
              <th>Remote directory</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((b, i) => (
              <tr key={b.id} onDoubleClick={() => ctx && (ctx.go(b), close())}>
                <td className="bm-name" title={b.name}>
                  {b.name}
                </td>
                <td className="mono bm-path" title={b.local}>
                  {b.local || <span className="muted">—</span>}
                </td>
                <td className="mono bm-path" title={b.remote}>
                  {b.remote || <span className="muted">—</span>}
                </td>
                <td className="right bm-actions">
                  {ctx && (
                    <button className="btn btn--sm btn--primary" title="Open this location" onClick={() => (ctx.go(b), close())}>
                      Go
                    </button>
                  )}
                  <button className="icon-btn" title="Move up" disabled={i === 0} onClick={() => move(b.id, -1)}>
                    <Icon name="up" size={13} />
                  </button>
                  <button className="icon-btn" title="Move down" disabled={i === shown.length - 1} onClick={() => move(b.id, 1)}>
                    <Icon name="chevronDown" size={13} />
                  </button>
                  <button className="icon-btn" title="Edit" onClick={() => void edit(b)}>
                    <Icon name="edit" size={13} />
                  </button>
                  <button className="icon-btn" title="Delete" onClick={() => void del(b)}>
                    <Icon name="trash" size={13} />
                  </button>
                </td>
              </tr>
            ))}
            {!bookmarks.length && (
              <tr>
                <td colSpan={4} className="muted center">
                  No bookmarks yet. Browse to a folder and use “Bookmark this location”, or click Add.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

export function openBookmarkManager(ctx?: BookmarkContext) {
  openModal((close) => <BookmarkManager ctx={ctx} close={close} />);
}

// ── SFTP panes register here, so the main toolbar can jump the one on screen ──

const targets = new Map<string, () => BookmarkContext>();

/** Called by an SFTP pane while mounted. Returns the unregister function. */
export function registerBookmarkTarget(paneId: string, get: () => BookmarkContext): () => void {
  targets.set(paneId, get);
  return () => {
    if (targets.get(paneId) === get) targets.delete(paneId);
  };
}

export function bookmarkTarget(paneId: string | null | undefined): BookmarkContext | undefined {
  return paneId ? targets.get(paneId)?.() : undefined;
}

/** The bookmarks dropdown. Without a pane to jump, the bookmarks are listed but disabled. */
export function bookmarkMenuItems(ctx?: BookmarkContext): MenuItem[] {
  const items: MenuItem[] = [];
  for (const { group, items: bms } of groupBookmarks(getBookmarks().bookmarks)) {
    if (group) items.push({ header: true, label: group });
    for (const b of bms) items.push({ label: b.name, disabled: !ctx, onClick: () => ctx?.go(b) });
  }
  if (items.length && !ctx) items.unshift({ header: true, label: "Open an SFTP pane to jump" });
  if (items.length) items.push({ separator: true });
  items.push(
    {
      label: "Bookmark this location…",
      disabled: !ctx || (!ctx.localPath && !ctx.remotePath),
      onClick: () => ctx && void editBookmark(bookmarkFromCurrent(ctx), ctx),
    },
    // Ctrl+O is an SFTP pane's shortcut: no hint when the menu has no pane to act on
    { label: "Manage bookmarks…", shortcut: ctx ? "Ctrl+O" : undefined, onClick: () => openBookmarkManager(ctx) },
  );
  return items;
}
