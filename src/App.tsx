import { openLocalShell, wireLocalShells } from "./state/local";
import { useEffect } from "react";
import { Logo } from "./components/Icon";
import { ContextMenu, DragGhost, ModalHost, Toasts } from "./components/Overlays";
import { Sidebar } from "./components/Sidebar";
import { StatusBar } from "./components/StatusBar";
import { TabBar } from "./components/TabBar";
import { TabView } from "./components/TabView";
import { Toolbar } from "./components/Toolbar";
import { VaultGate } from "./components/VaultGate";
import { checkEditLeftovers } from "./dialogs/EditLeftovers";
import { showKeyHelp } from "./dialogs/KeyHelp";
import { wireReminders } from "./notes/reminders";
import { openKeyManager } from "./dialogs/KeyManager";
import { openSessionEditor } from "./dialogs/SessionEditor";
import { useApp } from "./state/app";
import { wireAutoReconnect } from "./state/autoReconnect";
import { wireConnectionEvents } from "./state/connect";
import { installKeybindings } from "./state/keybindings";
import { wireAutoLock } from "./state/lock";
import { restoreTabs, wireTabRestore } from "./state/restore";
import { loadStore } from "./state/sessions";
import { useSettings } from "./state/settings";
import { forgetLegacyStorage, hydrateVaultLists, refreshVault, useVault } from "./state/vault";
import { wireQuitGuards } from "./state/quit";
import { wireUpdateCheck } from "./state/updates";
import { wireZoom } from "./state/zoom";
import { wireTerminalRegistry } from "./terminal/registry";
// vault-backed lists register themselves on import; make sure they exist before the vault opens
import "./state/bookmarks";
import "./state/history";
import "./state/notes";
import "./state/snippets";

export default function App() {
  const uiMode = useSettings((s) => s.uiMode);
  const collapsed = useSettings((s) => s.sidebarCollapsed);
  const tabs = useApp((s) => s.tabs);
  const activeTabId = useApp((s) => s.activeTabId);
  const unlocked = useVault((s) => s.state === "unlocked");
  const opened = useVault((s) => s.opened);

  useEffect(() => {
    wireAutoLock(); // first: it holds back the key press that comes too late
    wireTerminalRegistry();
    wireLocalShells();
    wireConnectionEvents();
    wireAutoReconnect();
    wireTabRestore();
    installKeybindings();
    wireZoom();
    wireQuitGuards();
    wireReminders();
    wireUpdateCheck();
    forgetLegacyStorage();
    void refreshVault();
  }, []);

  // everything saved lives in the vault: load it once it is open
  useEffect(() => {
    if (!unlocked) return;
    void loadStore().then(restoreTabs);
    void hydrateVaultLists();
    void checkEditLeftovers();
  }, [unlocked]);

  useEffect(() => {
    document.documentElement.dataset.ui = uiMode;
  }, [uiMode]);

  if (!opened)
    return (
      <div className="app">
        <VaultGate />
        <ModalHost />
        <Toasts />
      </div>
    );

  // Locked again: the lock screen covers the workspace, which stays as it is. Taking it down
  // would close every SFTP pane, and cancel its transfers. `inert`: no mouse, no keyboard.
  return (
    <div className="app">
      <div className="app__work" inert={!unlocked}>
        <Toolbar />
        <div className="main">
          {!collapsed && (
            <>
              <Sidebar />
              <SidebarResizer />
            </>
          )}
          <div className="workspace">
            {tabs.length > 0 && <TabBar />}
            <div className="tabs-area">
              {tabs.map((t) => (
                <TabView key={t.id} tab={t} active={t.id === activeTabId} />
              ))}
              {!tabs.length && <Welcome />}
            </div>
          </div>
        </div>
        <StatusBar />
        <ContextMenu />
        <DragGhost />
      </div>
      {!unlocked && <VaultGate />}
      <ModalHost />
      {unlocked && <Toasts />}
    </div>
  );
}

function SidebarResizer() {
  return (
    <div
      className="sidebar-resizer"
      onPointerDown={(e) => {
        e.preventDefault();
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const startX = e.clientX;
        const startW = useSettings.getState().sidebarWidth;
        document.body.classList.add("resizing-col");
        const move = (ev: PointerEvent) =>
          useSettings.getState().set({ sidebarWidth: Math.max(180, Math.min(480, startW + ev.clientX - startX)) });
        const up = () => {
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", up);
          document.body.classList.remove("resizing-col");
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", up);
      }}
    />
  );
}

function Welcome() {
  const prefix = useSettings((s) => s.prefixKey);
  return (
    <div className="welcome">
      <Logo size={64} />
      <h1>
        Hi<span className="brand__dash">-</span>Way
      </h1>
      <p className="muted">Type <code>user@host</code> in Quick connect, or double-click a saved session.</p>
      <div className="welcome__actions">
        <button className="btn btn--primary" onClick={() => openSessionEditor(null)}>
          New session
        </button>
        <button className="btn" onClick={() => void openLocalShell()}>
          PowerShell
        </button>
        <button className="btn" onClick={() => openKeyManager()}>
          SSH keys
        </button>
        <button className="btn" onClick={() => showKeyHelp()}>
          Shortcuts
        </button>
      </div>
      <p className="welcome__hint muted">
        Panes work like tmux: <kbd>{prefix}</kbd> then <kbd>%</kbd> / <kbd>"</kbd> to split, arrows to move, <kbd>z</kbd> to zoom,{" "}
        <kbd>s</kbd> to broadcast, <kbd>f</kbd> for SFTP.
      </p>
    </div>
  );
}
