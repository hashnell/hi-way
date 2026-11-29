import { useState } from "react";
import type { AuthMethod, SessionProfile } from "../api";
import { openForwardManager } from "../dialogs/ForwardManager";
import { showKeyHelp } from "../dialogs/KeyHelp";
import { openKeyManager } from "../dialogs/KeyManager";
import { promptDialog } from "../dialogs/Modal";
import { openSessionEditor } from "../dialogs/SessionEditor";
import { openSettings } from "../dialogs/SettingsDialog";
import { parseQuickConnect, uuid } from "../lib/util";
import { getFocusedPane, useApp } from "../state/app";
import { connectAndOpen, openSftp } from "../state/connect";
import { useSettings } from "../state/settings";
import { showMenu, toast } from "../state/ui";
import { Icon, Logo } from "./Icon";

const HISTORY_KEY = "hiway.quickHistory";

function loadHistory(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
  } catch {
    return [];
  }
}

export function Toolbar() {
  const sidebarCollapsed = useSettings((s) => s.sidebarCollapsed);
  const uiMode = useSettings((s) => s.uiMode);
  const hasFocusConn = useApp((s) => {
    const t = s.tabs.find((x) => x.id === s.activeTabId);
    const p = t ? s.panes[t.focusedPaneId] : undefined;
    return !!p && s.connections[p.connId]?.status === "connected";
  });

  const toolsMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, [
      { label: "New session…", onClick: () => openSessionEditor(null) },
      { label: "SSH key manager…", onClick: () => openKeyManager() },
      {
        label: "Port forwarding…",
        disabled: !hasFocusConn,
        onClick: () => {
          const p = getFocusedPane();
          if (p) openForwardManager(p.connId);
        },
      },
      { label: "Open SFTP for current connection", disabled: !hasFocusConn, onClick: () => openSftp() },
      { separator: true },
      { label: "Settings…", onClick: () => openSettings() },
      { label: "Keyboard shortcuts", shortcut: "Prefix ?", onClick: () => showKeyHelp() },
    ]);
  };

  return (
    <header className="toolbar">
      {sidebarCollapsed && (
        <button className="icon-btn" title="Show sessions" onClick={() => useSettings.getState().set({ sidebarCollapsed: false })}>
          <Icon name="sidebar" />
        </button>
      )}
      <div className="brand">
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
      <button className="icon-btn" title="Tools" onClick={toolsMenu}>
        <Icon name="menu" />
      </button>
    </header>
  );
}

function QuickConnect() {
  const [value, setValue] = useState("");
  const [auth, setAuth] = useState<AuthMethod>("password");
  const [history, setHistory] = useState<string[]>(loadHistory);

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
    const h = [label, ...history.filter((x) => x !== label)].slice(0, 15);
    setHistory(h);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(h));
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
        className="input input--bare quick__input"
        placeholder="Quick connect: user@host:port"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        list="hiway-quick-history"
        spellCheck={false}
        autoCapitalize="off"
      />
      <datalist id="hiway-quick-history">
        {history.map((h) => (
          <option key={h} value={h} />
        ))}
      </datalist>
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
