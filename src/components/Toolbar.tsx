import { useEffect, useRef, useState } from "react";
import type { AuthMethod, SessionProfile } from "../api";
import { showAbout } from "../dialogs/AboutDialog";
import { openExportDialog } from "../dialogs/ExportDialog";
import { openForwardManager } from "../dialogs/ForwardManager";
import { openImportDialog } from "../dialogs/ImportDialog";
import { showKeyHelp } from "../dialogs/KeyHelp";
import { openKeyManager } from "../dialogs/KeyManager";
import { openKnownHosts } from "../dialogs/KnownHosts";
import { promptDialog } from "../dialogs/Modal";
import { openSessionEditor } from "../dialogs/SessionEditor";
import { openSettings } from "../dialogs/SettingsDialog";
import { openSnippetManager, snippetMenuItems } from "../dialogs/SnippetDialogs";
import { cls, parseQuickConnect, uuid } from "../lib/util";
import { openNotesBoard } from "../notes/NotesBoard";
import { openNote } from "../notes/NoteEditor";
import { getActiveTab, getApp, getFocusedPane, useApp } from "../state/app";
import { listPanes } from "../state/layout";
import { bookmarkMenuItems, bookmarkTarget, openBookmarkManager } from "../dialogs/BookmarkDialogs";
import { connectAndOpen, openSftp } from "../state/connect";
import { lockNow } from "../state/lock";
import { useSettings } from "../state/settings";
import { getLocalShells, openLocalShell } from "../state/local";
import { setQuickHistory, useQuickHistory } from "../state/history";
import { type MenuItem, showMenu, toast } from "../state/ui";
import { checkForUpdates } from "../state/updates";
import { Icon, Logo } from "./Icon";

/** The SFTP pane bookmarks should jump: the focused pane if it is one, else the first in the active tab. */
function activeSftpPaneId(): string | null {
  const tab = getActiveTab();
  if (!tab) return null;
  const panes = getApp().panes;
  if (panes[tab.focusedPaneId]?.kind === "sftp") return tab.focusedPaneId;
  return listPanes(tab.layout).find((id) => panes[id]?.kind === "sftp") ?? null;
}

export function Toolbar() {
  const sidebarCollapsed = useSettings((s) => s.sidebarCollapsed);
  const uiMode = useSettings((s) => s.uiMode);
  const hasFocusConn = useApp((s) => {
    const t = s.tabs.find((x) => x.id === s.activeTabId);
    const p = t ? s.panes[t.focusedPaneId] : undefined;
    const c = p ? s.connections[p.connId] : undefined;
    return !!c && c.status === "connected" && !c.local;
  });

  const shellItems = async (): Promise<MenuItem[]> =>
    (await getLocalShells()).map((sh) => ({ label: `New ${sh.name} tab`, onClick: () => void openLocalShell(sh.id) }));

  const shellMenu = async (e: React.MouseEvent) => {
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items = await shellItems();
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, items.length ? items : [{ label: "No local shell found", disabled: true }]);
  };

  const toolsMenu = async (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const shells = await shellItems();
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, [
      { label: "New session…", onClick: () => openSessionEditor(null) },
      ...shells,
      { label: "SSH key manager…", onClick: () => openKeyManager() },
      { label: "Known hosts…", onClick: () => openKnownHosts() },
      {
        label: "Port forwarding…",
        disabled: !hasFocusConn,
        onClick: () => {
          const p = getFocusedPane();
          if (p) openForwardManager(p.connId);
        },
      },
      { label: "Open SFTP for current connection", disabled: !hasFocusConn, onClick: () => openSftp() },
      { label: "Snippets…", shortcut: "Ctrl+Shift+S", onClick: () => openSnippetManager() },
      { label: "New note…", shortcut: "Ctrl+Shift+N", onClick: () => openNote(null) },
      { label: "All notes…", onClick: () => openNotesBoard() },
      { label: "SFTP bookmarks…", onClick: () => openBookmarkManager(bookmarkTarget(activeSftpPaneId())) },
      { separator: true },
      { label: "Lock now", shortcut: "Ctrl+Shift+L", onClick: () => void lockNow() },
      { label: "Settings…", onClick: () => openSettings() },
      { label: "Export settings / data…", onClick: () => openExportDialog() },
      { label: "Import settings / data…", onClick: () => void openImportDialog() },
      { label: "Keyboard shortcuts", shortcut: "Prefix ?", onClick: () => showKeyHelp() },
      { separator: true },
      { label: "Check for updates", onClick: () => void checkForUpdates() },
      { label: "About Hi-Way", onClick: () => showAbout() },
    ]);
  };

  return (
    <header className="toolbar">
      {sidebarCollapsed && (
        <button className="icon-btn" title="Show sessions" onClick={() => useSettings.getState().set({ sidebarCollapsed: false })}>
          <Icon name="sidebar" />
        </button>
      )}
      <div
        className="brand"
        role="button"
        tabIndex={0}
        title="About Hi-Way"
        onClick={() => showAbout()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            showAbout();
          }
        }}
      >
        <Logo size={20} />
        <span className="brand__name">
          Hi<span className="brand__dash">-</span>Way
        </span>
      </div>
      <QuickConnect />
      <div className="toolbar__spacer" />
      <button className="icon-btn" title="New session" onClick={() => openSessionEditor(null)}>
        <Icon name="plus" />
      </button>
      <button
        className="icon-btn"
        title="New PowerShell tab (right-click for other shells)"
        onClick={() => void openLocalShell()}
        onContextMenu={(e) => void shellMenu(e)}
      >
        <Icon name="terminal" />
      </button>
      <button className="icon-btn" title="Open SFTP (Prefix f)" disabled={!hasFocusConn} onClick={() => openSftp()}>
        <Icon name="files" />
      </button>
      <button
        className="icon-btn"
        title="Port forwarding"
        disabled={!hasFocusConn}
        onClick={() => {
          const p = getFocusedPane();
          if (p) openForwardManager(p.connId);
        }}
      >
        <Icon name="forward" />
      </button>
      <button
        className="icon-btn"
        title="Snippets — paste into the focused terminal (Ctrl+Shift+S)"
        // keep keyboard focus in the terminal, so the pasted text lands where the user was typing
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          showMenu({ clientX: r.left, clientY: r.bottom + 2 }, snippetMenuItems());
        }}
      >
        <Icon name="code" />
      </button>
      <button
        className="icon-btn"
        title="SFTP bookmarks"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          showMenu({ clientX: r.left, clientY: r.bottom + 2 }, bookmarkMenuItems(bookmarkTarget(activeSftpPaneId())));
        }}
      >
        <Icon name="bookmark" />
      </button>
      <button className="icon-btn" title="SSH keys" onClick={() => openKeyManager()}>
        <Icon name="key" />
      </button>
      <button
        className="icon-btn"
        title={uiMode === "dark" ? "Light UI" : "Dark UI"}
        onClick={() => useSettings.getState().set({ uiMode: uiMode === "dark" ? "light" : "dark" })}
      >
        <Icon name={uiMode === "dark" ? "sun" : "moon"} />
      </button>
      <button className="icon-btn" title="Settings" onClick={() => openSettings()}>
        <Icon name="settings" />
      </button>
      <button className="icon-btn" title="Tools" onClick={(e) => void toolsMenu(e)}>
        <Icon name="menu" />
      </button>
    </header>
  );
}

function QuickConnect() {
  const [value, setValue] = useState("");
  const [auth, setAuth] = useState<AuthMethod>("password");
  const history = useQuickHistory((s) => s.items);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);

  const saveHistory = setQuickHistory;

  // like a <datalist>: show everything until the text stops matching an entry exactly, then filter
  const q = value.trim().toLowerCase();
  const shown = !q || history.some((h) => h.toLowerCase() === q) ? history : history.filter((h) => h.toLowerCase().includes(q));
  const listOpen = open && shown.length > 0;

  useEffect(() => {
    setActive((a) => Math.min(a, shown.length - 1));
  }, [shown.length]);

  const pick = (h: string) => {
    setValue(h);
    setOpen(false);
    setActive(-1);
    inputRef.current?.focus();
  };

  const removeEntry = (h: string) => {
    saveHistory(history.filter((x) => x !== h));
    inputRef.current?.focus();
  };

  const go = async () => {
    const parsed = parseQuickConnect(value);
    if (!parsed) {
      toast.warn("Enter a target like user@host:22");
      return;
    }
    let username = parsed.username;
    if (!username) {
      const u = await promptDialog({ title: "Quick connect", label: `Username for ${parsed.host}`, validate: (v) => (v.trim() ? null : "Username required") });
      if (!u) return;
      username = u.trim();
    }
    const label = `${username}@${parsed.host}${parsed.port !== 22 ? ":" + parsed.port : ""}`;
    const profile: SessionProfile = {
      id: uuid(),
      name: label,
      folderId: null,
      host: parsed.host,
      port: parsed.port,
      username,
      auth,
      keyPath: null,
      jumpSessionId: null,
      startupCommand: null,
      forwards: [],
      colorTag: null,
      term: {},
      savePassword: false,
    };
    saveHistory([label, ...history.filter((x) => x !== label)]);
    setOpen(false);
    const info = await connectAndOpen({ profile });
    if (info) setValue("");
  };

  return (
    <form
      className="quick"
      onSubmit={(e) => {
        e.preventDefault();
        void go();
      }}
    >
      <Icon name="bolt" size={14} className="quick__icon" />
      <input
        ref={inputRef}
        className="input input--bare quick__input"
        placeholder="Quick connect: user@host:port"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onMouseDown={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!listOpen) return setOpen(true);
            const n = shown.length;
            setActive((a) => (e.key === "ArrowDown" ? (a + 1) % n : (a - 1 + n) % n));
          } else if (e.key === "Enter" && listOpen && active >= 0) {
            e.preventDefault();
            pick(shown[active]);
          } else if (e.key === "Delete" && e.shiftKey && listOpen && active >= 0) {
            e.preventDefault();
            removeEntry(shown[active]);
          } else if (e.key === "Escape" && listOpen) {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }
        }}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        role="combobox"
        aria-expanded={listOpen}
      />
      {history.length > 0 && (
        <button
          type="button"
          className="quick__toggle"
          tabIndex={-1}
          title="Recent connections"
          onMouseDown={(e) => {
            e.preventDefault();
            inputRef.current?.focus();
            setOpen((o) => !o);
          }}
        >
          <Icon name="chevronDown" size={12} />
        </button>
      )}
      {listOpen && (
        <div className="quick__list" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {shown.map((h, i) => (
            <div
              key={h}
              role="option"
              aria-selected={i === active}
              className={cls("quick__item", i === active && "quick__item--active")}
              onMouseEnter={() => setActive(i)}
              onClick={(e) => (e.shiftKey ? removeEntry(h) : pick(h))}
              title="Click to use · Shift+click to remove from history"
            >
              <span className="quick__item-text">{h}</span>
              <button
                type="button"
                className="quick__remove"
                tabIndex={-1}
                title="Remove from history"
                onClick={(e) => {
                  e.stopPropagation();
                  removeEntry(h);
                }}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ))}
          <div className="quick__hint">Shift+click or Shift+Del to remove</div>
        </div>
      )}
      <select className="quick__auth" value={auth} onChange={(e) => setAuth(e.target.value as AuthMethod)} title="Authentication">
        <option value="password">Password</option>
        <option value="agent">Agent</option>
      </select>
      <button className="btn btn--sm btn--primary" type="submit">
        Connect
      </button>
    </form>
  );
}
