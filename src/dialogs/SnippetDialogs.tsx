import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { activeGroup, arrowDir, ctrlTabDir, GroupTabs, stepGroup } from "../components/GroupTabs";
import { Icon } from "../components/Icon";
import { cls } from "../lib/util";
import { getApp, getFocusedPane, useApp } from "../state/app";
import { groupBookmarks } from "../state/bookmarks";
import { getSnippets, type Snippet, useSnippets } from "../state/snippets";
import { type MenuItem, openModal, toast } from "../state/ui";
import { focusTerm, pasteSnippet } from "../terminal/registry";
import { confirmDialog, Modal } from "./Modal";

/** The terminal pane a snippet would go to right now, if any. */
function targetPane() {
  const p = getFocusedPane();
  return p?.kind === "terminal" ? p : null;
}

/** Pastes a snippet into the focused terminal pane and gives that pane the keyboard back. */
export async function runSnippet(s: Snippet) {
  const p = targetPane();
  if (!p) return void toast.warn("Focus a terminal pane to paste a snippet");
  if ((await pasteSnippet(p.id, s)) === "closed") return void toast.warn(`Snippet “${s.name}”: the shell in this pane is not running`);
  requestAnimationFrame(() => focusTerm(p.id));
}

function SnippetForm({ initial, done }: { initial: Partial<Snippet>; done: (saved: Partial<Snippet> | null) => void }) {
  const groups = [...new Set(useSnippets((s) => s.snippets).map((s) => s.group).filter(Boolean))];
  const [s, setS] = useState({ name: "", group: "", body: "", run: false, ...initial });
  const [err, setErr] = useState<string | null>(null);
  const up = (patch: Partial<Snippet>) => {
    setS((x) => ({ ...x, ...patch }));
    setErr(null);
  };

  const submit = () => {
    if (!s.name.trim()) return setErr("Name required");
    if (!s.body.trim()) return setErr("Snippet text required");
    getSnippets().save(s);
    done(s);
  };

  return (
    <Modal
      title={initial.id ? "Edit snippet" : "New snippet"}
      onClose={() => done(null)}
      width={560}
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
          <input className="input" value={s.name} onChange={(e) => up({ name: e.target.value })} spellCheck={false} data-autofocus />
        </label>
        <label className="field">
          <span className="field__label">Group (optional)</span>
          <input className="input" list="sn-groups" value={s.group} onChange={(e) => up({ group: e.target.value })} spellCheck={false} />
          <datalist id="sn-groups">
            {groups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </label>
        <label className="field field--wide">
          <span className="field__label">Snippet</span>
          <textarea
            className="input mono sn-body"
            rows={8}
            value={s.body}
            onChange={(e) => up({ body: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.ctrlKey) {
                e.preventDefault();
                submit();
              }
            }}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
          />
        </label>
        <label className="check field--wide">
          <input type="checkbox" checked={s.run} onChange={(e) => up({ run: e.target.checked })} />
          Press Enter after pasting (run it straight away)
        </label>
        <button type="submit" hidden />
      </form>
      <div className="hint">Snippets are global: they paste into whichever terminal pane is focused — SSH, PowerShell, bash, cmd… Ctrl+Enter saves.</div>
      {err && <div className="form-error">{err}</div>}
    </Modal>
  );
}

/** Opens the add / edit form. Resolves to what was saved, or null if it was cancelled. */
export function editSnippet(initial: Partial<Snippet>): Promise<Partial<Snippet> | null> {
  return new Promise((resolve) => {
    openModal(
      (close) => (
        <SnippetForm
          initial={initial}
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

function preview(body: string) {
  const lines = body.split("\n");
  return lines.length > 1 ? `${lines[0]}  … (+${lines.length - 1} line${lines.length > 2 ? "s" : ""})` : body;
}

/** The group tab last open, for the next time the dialog opens (this run only: group names belong in the vault). */
let lastTab = "";

function SnippetManager({ close }: { close: () => void }) {
  const snippets = useSnippets((s) => s.snippets);
  const { remove, move } = getSnippets();
  const canPaste = useApp((st) => {
    const t = st.tabs.find((x) => x.id === st.activeTabId);
    return !!t && st.panes[t.focusedPaneId]?.kind === "terminal";
  });
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [tab, setTab] = useState(lastTab);
  const tbody = useRef<HTMLTableSectionElement>(null);
  const tabbar = useRef<HTMLDivElement>(null);
  const filter = useRef<HTMLInputElement>(null);

  const query = q.trim().toLowerCase();
  const shown = query
    ? snippets.filter((s) => s.name.toLowerCase().includes(query) || s.group.toLowerCase().includes(query) || s.body.toLowerCase().includes(query))
    : snippets;
  // one tab per group; a filter looks through all of them and lists its matches under group headings
  const tabs = groupBookmarks(snippets);
  const active = activeGroup(tabs, tab);
  const showTabs = tabs.length > 1 || !!active;
  const groups = query ? groupBookmarks(shown) : tabs.filter((t) => t.group === active);
  const flat = groups.flatMap((g) => g.items);
  const selId = flat[Math.min(sel, flat.length - 1)]?.id;

  useEffect(() => setSel(0), [query, active]);
  useEffect(() => {
    tbody.current?.querySelector(".sn-row--sel")?.scrollIntoView({ block: "nearest" });
  }, [selId]);

  const openTab = (group: string) => {
    lastTab = group;
    setTab(group);
    setQ("");
    filter.current?.focus();
  };

  /** Add / edit, then show the tab the snippet ended up in (a filter stays as it is). */
  const edit = async (initial: Partial<Snippet>) => {
    const saved = await editSnippet(initial);
    if (saved) setTab((lastTab = (saved.group ?? "").trim()));
    requestAnimationFrame(() => filter.current?.focus());
  };

  const paste = (s: Snippet) => {
    close();
    void runSnippet(s);
  };

  const del = async (s: Snippet) => {
    const ok = await confirmDialog({
      title: "Delete snippet?",
      message: (
        <>
          Delete the snippet <code>{s.name}</code>?
        </>
      ),
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) remove(s.id);
  };

  const onTabKey = (e: KeyboardEvent) => {
    const dir = ctrlTabDir(e);
    if (!dir) return;
    e.preventDefault();
    openTab(stepGroup(tabs, active, dir));
  };

  const onFilterKey = (e: KeyboardEvent) => {
    const dir = arrowDir(e);
    if (!q && dir) {
      e.preventDefault();
      return openTab(stepGroup(tabs, active, dir));
    }
    if (!flat.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = flat.length;
      setSel((i) => (Math.min(i, n - 1) + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter" && canPaste) {
      e.preventDefault();
      const s = flat.find((x) => x.id === selId);
      if (s) paste(s);
    }
  };

  return (
    <Modal
      title="Snippets"
      onClose={close}
      onKeyDown={onTabKey}
      width={760}
      footer={
        <>
          <button className="btn" style={{ marginRight: "auto" }} onClick={() => void edit({ group: active })}>
            <Icon name="plus" size={13} /> Add…
          </button>
          <button className="btn" onClick={close}>
            Close
          </button>
        </>
      }
    >
      <div className="input-row sn-filter">
        <Icon name="search" size={14} className="muted" />
        <input
          ref={filter}
          className="input"
          placeholder={`Filter ${showTabs ? "all " : ""}snippets — ↑↓ to choose, ${tabs.length > 1 ? "←→ to switch tab, " : ""}Enter to paste`}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onFilterKey}
          spellCheck={false}
          data-autofocus
        />
      </div>
      {!canPaste && <div className="hint">No terminal pane is focused — snippets can be edited here, but not pasted.</div>}
      {showTabs && (
        <GroupTabs
          ref={tabbar}
          tabs={tabs.map(({ group, items }) => ({ group, count: query ? (groups.find((g) => g.group === group)?.items.length ?? 0) : items.length }))}
          active={query ? null : active}
          onOpen={openTab}
        />
      )}
      <div className="entry-scroll">
        <table className="table bm-table table--compact sn-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Snippet</th>
              <th />
            </tr>
          </thead>
          <tbody ref={tbody}>
            {groups.map(({ group, items }) => [
              query && group ? (
                <tr key={`g:${group}`} className="bm-group">
                  <td colSpan={3}>{group}</td>
                </tr>
              ) : null,
              ...items.map((s, i) => (
                <tr
                  key={s.id}
                  className={cls(s.id === selId && "sn-row--sel")}
                  onClick={() => setSel(flat.indexOf(s))}
                  onDoubleClick={() => canPaste && paste(s)}
                >
                  <td className="bm-name" title={s.name}>
                    {s.name}
                    {s.run && <span className="sn-run" title="Presses Enter after pasting">↵</span>}
                  </td>
                  <td className="mono bm-path" title={s.body}>
                    {preview(s.body)}
                  </td>
                  <td className="right bm-actions">
                    <button className="btn btn--sm btn--primary" title="Paste into the focused terminal" disabled={!canPaste} onClick={() => paste(s)}>
                      Paste
                    </button>
                    <button className="icon-btn" title="Move up" disabled={!!query || i === 0} onClick={() => move(s.id, -1)}>
                      <Icon name="up" size={13} />
                    </button>
                    <button className="icon-btn" title="Move down" disabled={!!query || i === items.length - 1} onClick={() => move(s.id, 1)}>
                      <Icon name="chevronDown" size={13} />
                    </button>
                    <button className="icon-btn" title="Edit" onClick={() => void edit(s)}>
                      <Icon name="edit" size={13} />
                    </button>
                    <button className="icon-btn" title="Delete" onClick={() => void del(s)}>
                      <Icon name="trash" size={13} />
                    </button>
                  </td>
                </tr>
              )),
            ])}
            {!flat.length && (
              <tr>
                <td colSpan={3} className="muted center">
                  {snippets.length ? "No snippet matches the filter." : "No snippets yet. Click Add, or select text in a terminal and use “Save selection as snippet”."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

export function openSnippetManager() {
  // the dialog takes focus; give it back to the terminal when it closes without pasting
  const p = targetPane();
  const refocus = () => p && requestAnimationFrame(() => getApp().panes[p.id] && focusTerm(p.id));
  openModal(
    (close) => (
      <SnippetManager
        close={() => {
          close();
          refocus();
        }}
      />
    ),
    refocus,
  );
}

/** Quick-pick menu items: every snippet, then add / manage. */
export function snippetMenuItems(): MenuItem[] {
  const items: MenuItem[] = [];
  const canPaste = !!targetPane();
  for (const { group, items: list } of groupBookmarks(getSnippets().snippets)) {
    if (group) items.push({ header: true, label: group });
    for (const s of list) items.push({ label: s.name, disabled: !canPaste, onClick: () => void runSnippet(s) });
  }
  if (items.length) items.push({ separator: true });
  items.push({ label: "New snippet…", onClick: () => void editSnippet({}) }, { label: "Manage snippets…", shortcut: "Ctrl+Shift+S", onClick: () => openSnippetManager() });
  return items;
}
