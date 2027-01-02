import { type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from "react";
import type { ISearchOptions } from "@xterm/addon-search";
import { closePaneAction } from "../state/actions";
import { getApp, useApp } from "../state/app";
import { openSftp, reconnectAction } from "../state/connect";
import { getSettings } from "../state/settings";
import { ConnLost } from "../components/ConnLost";
import { showMenu } from "../state/ui";
import {
  attach,
  clearTerm,
  copySelection,
  detach,
  fit,
  focusTerm,
  getInst,
  getSelection,
  hasSelection,
  pasteInto,
  reopen,
  selectAll,
  themeBackground,
} from "./registry";
import { openForwardManager } from "../dialogs/ForwardManager";
import { editSnippet, openSnippetManager } from "../dialogs/SnippetDialogs";

export function TerminalPane({ paneId, focused, visible }: { paneId: string; focused: boolean; visible: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const pane = useApp((s) => s.panes[paneId]);
  const conn = useApp((s) => (pane ? s.connections[pane.connId] : undefined));
  const searchOpen = useApp((s) => !!s.searchOpen[paneId]);
  // re-render on session/theme change for the background colour
  useApp((s) => s.sessions);

  // not before it is first seen: a tab of the last time opens its shell only then
  const [seen, setSeen] = useState(visible);
  if (visible && !seen) setSeen(true);

  useEffect(() => {
    const el = ref.current;
    if (!el || !seen) return;
    attach(paneId, el);
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fit(paneId));
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      detach(paneId, el);
    };
  }, [paneId, seen]);

  useEffect(() => {
    if (focused && visible && !searchOpen) {
      const t = setTimeout(() => focusTerm(paneId), 0);
      return () => clearTimeout(t);
    }
  }, [focused, visible, searchOpen, paneId]);

  useEffect(() => {
    if (visible) requestAnimationFrame(() => fit(paneId));
  }, [visible, paneId]);

  if (!pane) return null;

  const onContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    getApp().focusPane(paneId);
    if (getSettings().rightClick === "paste" && !e.shiftKey) {
      if (hasSelection(paneId)) void copySelection(paneId).then(() => getInst(paneId)?.term.clearSelection());
      else void pasteInto(paneId);
      return;
    }
    const live = conn?.status === "connected";
    const ssh = live && !conn?.local;
    showMenu(e, [
      { label: "Copy", shortcut: "Ctrl+Shift+C", disabled: !hasSelection(paneId), onClick: () => void copySelection(paneId) },
      { label: "Paste", shortcut: "Ctrl+Shift+V", onClick: () => void pasteInto(paneId) },
      { label: "Snippets…", shortcut: "Ctrl+Shift+S", onClick: () => openSnippetManager() },
      ...(hasSelection(paneId) ? [{ label: "Save selection as snippet…", onClick: () => void editSnippet({ body: getSelection(paneId) }) }] : []),
      { label: "Select all", onClick: () => selectAll(paneId) },
      { label: "Clear scrollback", onClick: () => clearTerm(paneId) },
      { label: "Find…", shortcut: "Ctrl+Shift+F", onClick: () => getApp().setSearchOpen(paneId, true) },
      { separator: true },
      { label: "Split side by side", shortcut: "Prefix %", disabled: !live, onClick: () => getApp().splitFocused("row", "terminal", paneId) },
      { label: "Split stacked", shortcut: 'Prefix "', disabled: !live, onClick: () => getApp().splitFocused("col", "terminal", paneId) },
      ...(conn?.local
        ? []
        : [
            { label: "Open SFTP here", shortcut: "Prefix f", disabled: !ssh, onClick: () => openSftp({ paneId }) },
            { label: "Port forwarding…", disabled: !ssh, onClick: () => openForwardManager(pane.connId) },
          ]),
      { separator: true },
      { label: "Zoom pane", shortcut: "Prefix z", onClick: () => getApp().toggleZoom() },
      pane.status === "open"
        ? { label: "Reopen shell", onClick: () => reopen(paneId) }
        : { label: live ? "Reopen shell" : "Reconnect", onClick: () => (live ? reopen(paneId) : reconnectAction(pane.connId)) },
      { label: "Close pane", shortcut: "Prefix x", danger: true, onClick: () => void closePaneAction(paneId) },
    ]);
  };

  const endText =
    pane.status === "disconnected"
      ? pane.message ? `Disconnected — ${pane.message}` : "Not connected"
      : pane.status === "error"
        ? `Shell failed${pane.message ? ` — ${pane.message}` : ""}`
        : `Session ended${pane.message ? ` (${pane.message})` : ""}`;
  const ended = pane.status === "exited" || pane.status === "disconnected" || pane.status === "error";

  return (
    <div className="term-pane" style={{ background: themeBackground(paneId) }} onContextMenu={onContextMenu}>
      <div className="term-container" ref={ref} />
      {searchOpen && <SearchBox paneId={paneId} />}
      {pane.status === "opening" && <div className="term-badge">opening shell…</div>}
      {ended && (
        <div className="term-ended">
          {conn && conn.status !== "connected" ? (
            <ConnLost conn={conn} otherwise={endText} keys />
          ) : (
            <>
              <span>{endText}</span>
              <button className="btn btn--sm btn--primary" onClick={() => reopen(paneId)}>
                Reopen <kbd>R</kbd>
              </button>
            </>
          )}
          <button className="btn btn--sm" onClick={() => getApp().closePane(paneId)}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}

function SearchBox({ paneId }: { paneId: string }) {
  const [q, setQ] = useState("");
  const [caseSensitive, setCase] = useState(false);
  const [regex, setRegex] = useState(false);
  const [wholeWord, setWhole] = useState(false);
  const [res, setRes] = useState<{ i: number; n: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const inst = getInst(paneId);
    if (!inst) return;
    const d = inst.search.onDidChangeResults((r) => setRes({ i: r.resultIndex, n: r.resultCount }));
    return () => {
      d.dispose();
      inst.search.clearDecorations();
    };
  }, [paneId]);

  const opts = (incremental = false): ISearchOptions => ({
    caseSensitive,
    regex,
    wholeWord,
    incremental,
    decorations: {
      matchBackground: "#5a4a1a",
      matchOverviewRuler: "#f5b82e",
      activeMatchBackground: "#f5b82e",
      activeMatchColorOverviewRuler: "#ffd97a",
    },
  });

  const find = (dir: 1 | -1, incremental = false) => {
    const inst = getInst(paneId);
    if (!inst) return;
    if (!q) {
      inst.search.clearDecorations();
      setRes(null);
      return;
    }
    try {
      if (dir === 1) inst.search.findNext(q, opts(incremental));
      else inst.search.findPrevious(q, opts());
    } catch {
      /* invalid regex */
    }
  };

  useEffect(() => {
    find(1, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, caseSensitive, regex, wholeWord]);

  const close = () => {
    getApp().setSearchOpen(paneId, false);
    focusTerm(paneId);
  };

  return (
    <div className="term-search" onContextMenu={(e) => e.stopPropagation()}>
      <input
        ref={inputRef}
        className="input input--sm"
        placeholder="Find in scrollback"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            find(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
        spellCheck={false}
      />
      <span className="term-search__count">{res ? (res.n ? `${res.i + 1}/${res.n}` : "0") : ""}</span>
      <button className={`toggle ${caseSensitive ? "on" : ""}`} title="Match case" onClick={() => setCase(!caseSensitive)}>
        Aa
      </button>
      <button className={`toggle ${wholeWord ? "on" : ""}`} title="Whole word" onClick={() => setWhole(!wholeWord)}>
        ab
      </button>
      <button className={`toggle ${regex ? "on" : ""}`} title="Regular expression" onClick={() => setRegex(!regex)}>
        .*
      </button>
      <button className="icon-btn" title="Previous (Shift+Enter)" onClick={() => find(-1)}>
        ↑
      </button>
      <button className="icon-btn" title="Next (Enter)" onClick={() => find(1)}>
        ↓
      </button>
      <button className="icon-btn" title="Close (Esc)" onClick={close}>
        ✕
      </button>
    </div>
  );
}
