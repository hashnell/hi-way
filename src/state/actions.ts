// UI-level actions shared by keybindings, menus and buttons.
import { confirmDialog, promptDialog } from "../dialogs/Modal";
import { getActiveTab, getApp, getFocusedPane } from "./app";
import { listPanes } from "./layout";
import { getSettings } from "./settings";

function liveTerminals(paneIds: string[]) {
  const s = getApp();
  return paneIds.filter((id) => {
    const p = s.panes[id];
    return p?.kind === "terminal" && p.status === "open";
  }).length;
}

export async function closePaneAction(paneId?: string) {
  const id = paneId ?? getFocusedPane()?.id;
  if (!id) return;
  if (getSettings().confirmOnClose && liveTerminals([id]) > 0) {
    const ok = await confirmDialog({
      title: "Close pane?",
      message: "The shell in this pane is still running. Close it?",
      confirmLabel: "Close pane",
      danger: true,
    });
    if (!ok) return;
  }
  getApp().closePane(id);
}

export async function closeTabAction(tabId?: string) {
  const tab = tabId ? getApp().tabs.find((t) => t.id === tabId) : getActiveTab();
  if (!tab) return;
  const n = liveTerminals(listPanes(tab.layout));
  if (getSettings().confirmOnClose && n > 0) {
    const ok = await confirmDialog({
      title: "Close tab?",
      message: `“${tab.title}” has ${n} running shell${n > 1 ? "s" : ""}. Close the tab? The SSH connection stays available in the Connections list.`,
      confirmLabel: "Close tab",
      danger: true,
    });
    if (!ok) return;
  }
  getApp().closeTab(tab.id);
}

export async function closeOtherTabs(tabId: string) {
  const others = getApp().tabs.filter((t) => t.id !== tabId);
  if (!others.length) return;
  if (getSettings().confirmOnClose) {
    const ok = await confirmDialog({
      title: "Close other tabs?",
      message: `Close ${others.length} other tab${others.length > 1 ? "s" : ""}?`,
      confirmLabel: "Close",
      danger: true,
    });
    if (!ok) return;
  }
  others.forEach((t) => getApp().closeTab(t.id));
}

export async function renameTabAction(tabId?: string) {
  const tab = tabId ? getApp().tabs.find((t) => t.id === tabId) : getActiveTab();
  if (!tab) return;
  const v = await promptDialog({ title: "Rename tab", label: "Tab title", initial: tab.title });
  if (v != null) getApp().renameTab(tab.id, v);
}
