// Import a backup file made by Export: settings, and (advanced backups) the vault's contents.
//
// Advanced backups go in two steps: the file's export password opens it and shows what a merge
// or a replace would do — including sessions that would act on their own once connected —
// before anything is changed. The backend picks and reads the file; the page only gets a token.

import { type FormEvent, type ReactNode, useMemo, useState } from "react";
import {
  type ActingSession,
  type ExportContents,
  type ForwardSpec,
  type ImportInfo,
  type ImportPreview,
  type ImportResult,
  type NetworkPath,
  type VaultCounts,
  importApply,
  importCancel,
  importPick,
  importUnlock,
} from "../api";
import { forwardExposure } from "../lib/forwards";
import { cls, errMsg } from "../lib/util";
import { loadStore } from "../state/sessions";
import { type Settings, applyImportedSettings, changedSettings, getSettings } from "../state/settings";
import { openModal, toast } from "../state/ui";
import { hydrateVaultLists, useVault } from "../state/vault";
import { setZoom } from "../state/zoom";
import { getTheme } from "../terminal/themes";
import { confirmDialog, Modal } from "./Modal";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function describeCounts(c: Partial<VaultCounts>, empty = "nothing"): string {
  const parts = [
    c.sessions && plural(c.sessions, "session"),
    c.folders && plural(c.folders, "folder"),
    c.bookmarks && plural(c.bookmarks, "bookmark"),
    c.snippets && plural(c.snippets, "snippet"),
    c.notes && plural(c.notes, "note"),
    c.quickHistory && plural(c.quickHistory, "history entry", "history entries"),
  ].filter(Boolean);
  return parts.join(", ") || empty;
}

/** The header's summary is unauthenticated: only plain non-negative counts are shown. */
function describeContents(raw: ExportContents): string {
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
  const c: VaultCounts = {
    sessions: n(raw.sessions),
    folders: n(raw.folders),
    bookmarks: n(raw.bookmarks),
    snippets: n(raw.snippets),
    notes: n(raw.notes),
    quickHistory: n(raw.quickHistory),
  };
  const saved = n(raw.savedPasswords);
  return `${describeCounts(c, "no saved data")}${saved ? ` (${saved} with a saved password)` : ""}`;
}

// ── settings that would change ──

const SETTING_LABELS: Record<keyof Settings, string> = {
  uiMode: "Appearance",
  theme: "Terminal theme",
  fontFamily: "Terminal font",
  fontSize: "Font size",
  scrollback: "Scrollback lines",
  copyOnSelect: "Copy on select",
  rightClick: "Right-click in a terminal",
  prefixKey: "Prefix key",
  confirmOnClose: "Confirm before closing / quitting",
  confirmMultilinePaste: "Confirm multi-line paste",
  autoLockMinutes: "Lock automatically",
  maxTransfers: "SFTP transfers at once",
  cursorBlink: "Cursor blink",
  autoReconnect: "Reconnect by itself",
  restoreTabs: "Reopen the last tabs",
  checkUpdates: "Look for updates",
  editorPath: "Editor",
  highlight: "Colour words in terminals",
  highlightRed: "Words in red",
  highlightYellow: "Words in yellow",
  highlightGreen: "Words in green",
  sidebarCollapsed: "Sidebar collapsed",
  sidebarWidth: "Sidebar width",
  notesCollapsed: "Notes folded away",
  notesHeight: "Height of the notes",
  uiZoom: "Zoom",
};

function showSetting(k: keyof Settings, v: unknown): string {
  if (typeof v === "boolean") return v ? "on" : "off";
  if (k === "theme") return getTheme(String(v)).name;
  if (k === "uiZoom") return `${Math.round(Number(v) * 100)}%`;
  if (k === "rightClick") return v === "paste" ? "pastes" : "shows a menu";
  if (k === "autoLockMinutes") return v ? `after ${v} min` : "never";
  const s = String(v);
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

/** Changes that take a safety check away. */
function riskNote(k: keyof Settings, v: unknown): string | null {
  if (k === "confirmMultilinePaste" && v === false) return "pasted text with line breaks runs at once, without asking";
  if (k === "confirmOnClose" && v === false) return "tabs and the app close without asking, even with connections open";
  if (k === "autoLockMinutes") {
    const now = getSettings().autoLockMinutes;
    if (now && (!v || Number(v) > now)) return "Hi-Way stays unlocked for longer when nobody is using it";
  }
  if (k === "rightClick" && v === "paste") return "a right-click in a terminal pastes the clipboard, which may run commands";
  return null;
}

function SettingsChanges({ changes }: { changes: Partial<Settings> }) {
  const keys = Object.keys(changes) as (keyof Settings)[];
  if (keys.length === 0) return <div className="hint">The settings in this file are the same as yours.</div>;
  return (
    <ul className="import-list">
      {keys.map((k) => {
        const risk = riskNote(k, changes[k]);
        return (
          <li key={k}>
            {SETTING_LABELS[k]}: <span className="muted">{showSetting(k, getSettings()[k])}</span> →{" "}
            <b>{showSetting(k, changes[k])}</b>
            {risk && <div className="text-danger import-risk">⚠ Turns a safeguard off: {risk}.</div>}
          </li>
        );
      })}
    </ul>
  );
}

// ── sessions that act on their own ──

function describeForward(f: ForwardSpec): string {
  const bind = `${f.bindHost.trim() || "localhost"}:${f.bindPort || "(any)"}`;
  const dest = `${f.destHost ?? "?"}:${f.destPort ?? "?"}`;
  switch (f.kind) {
    case "local":
      return `local ${bind} → ${dest} (via the server)`;
    case "remote":
      return `remote: server ${bind} → ${dest} (on this PC's side)`;
    case "dynamic":
      return `SOCKS proxy on ${bind}`;
  }
}

function ActingList({ acting, replace }: { acting: ActingSession[]; replace: boolean }) {
  // a merge keeps the sessions already here, so only new ones would bring their actions in
  const shown = replace ? acting : acting.filter((a) => a.new);
  if (shown.length === 0) return null;
  return (
    <div className="warn-box import-acting">
      <b>
        {plural(shown.length, "session")} in this file act{shown.length === 1 ? "s" : ""} on {shown.length === 1 ? "its" : "their"} own
        when connected.
      </b>{" "}
      Import only if you trust where this file came from.
      <ul className="import-list">
        {shown.map((a, i) => (
          <li key={i}>
            <b>{a.name || "(no name)"}</b> <span className="mono muted">{a.target}</span>
            {a.startupCommand && (
              <div>
                Runs on the server: <code className="import-cmd">{a.startupCommand}</code>
              </div>
            )}
            {a.autoForwards.map((f, j) => {
              const exposure = forwardExposure(f);
              return (
                <div key={j}>
                  Opens a forward: <span className="mono">{describeForward(f)}</span>
                  {exposure && <div className="text-danger import-risk">⚠ {exposure}</div>}
                </div>
              );
            })}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Keys and folders on other computers: Windows signs in there by itself when they are used. */
function NetworkList({ paths, replace }: { paths: NetworkPath[]; replace: boolean }) {
  const shown = replace ? paths : paths.filter((p) => p.new);
  if (shown.length === 0) return null;
  return (
    <div className="warn-box import-acting">
      <b>
        {plural(shown.length, "entry", "entries")} in this file use{shown.length === 1 ? "s" : ""} a path on another computer.
      </b>{" "}
      Opening such a path makes Windows sign in to that computer, which can expose your Windows password. Import only if you know
      these addresses.
      <ul className="import-list">
        {shown.map((p, i) => (
          <li key={i}>
            <b>{p.name || "(no name)"}</b> <span className="muted">{p.kind === "session" ? "private key of a session" : "local folder of a bookmark"}</span>
            <div>
              <code className="import-cmd">{p.path}</code>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── the dialog ──

function applySettings(raw: Record<string, unknown>): number {
  const n = applyImportedSettings(raw);
  setZoom(getSettings().uiZoom); // snaps to a zoom stop
  return n;
}

function describeResult(r: ImportResult): string {
  return describeCounts(r, "");
}

function ImportDialog({ info, close }: { info: ImportInfo; close: () => void }) {
  const token = info.token;
  const advanced = info.hasVault && !!token;
  const vaultMode = useVault((s) => s.mode);
  const settingsChanges = useMemo(() => (info.settings ? changedSettings(info.settings) : {}), [info.settings]);
  const nChanges = Object.keys(settingsChanges).length;
  const [withSettings, setWithSettings] = useState(false);
  const [replace, setReplace] = useState(false);
  const [pw, setPw] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const when = info.exportedAt ? new Date(info.exportedAt) : null;

  const unlock = async () => {
    if (!token) return;
    if (!pw) return setErr("Enter the export password of this file");
    setBusy(true);
    setErr(null);
    try {
      setPreview(await importUnlock(token, pw));
      setPw("");
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!token || !preview) return;
    if (replace) {
      const gone = describeCounts(preview.replaceRemoves, "");
      const ok = await confirmDialog({
        title: "Replace all saved data?",
        message: (
          <>
            Your saved sessions, passwords, folders, bookmarks, snippets, notes and history will be replaced by the ones in this
            file{gone ? <> — <b>{gone}</b> that are not in the file will be gone</> : null}. A copy of the current vault is
            kept (vault-before-import-….dat in %APPDATA%\Hi-Way).
          </>
        ),
        confirmLabel: "Replace",
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    setErr(null);
    try {
      const r = await importApply(token, replace);
      const nSettings = withSettings && info.settings ? applySettings(info.settings) : 0;
      // show what the vault holds now
      await loadStore();
      await hydrateVaultLists();
      const what = describeResult(r);
      const settingsNote = nSettings ? " Settings applied." : "";
      if (r.replaced) toast.success("Data replaced from backup", `${what || "The backup was empty."}${settingsNote}`);
      else toast.success("Backup merged", `${what ? `Added ${what}.` : "Nothing new to add."}${settingsNote}`);
      close();
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
    }
  };

  const applyBasic = () => {
    if (!info.settings) return setErr("This file holds no settings");
    const n = applySettings(info.settings);
    toast.success("Settings imported", `${plural(n, "setting")} applied from ${info.fileName}`);
    close();
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!advanced) return applyBasic();
    if (!preview) return void unlock();
    return void apply();
  };

  const mode = (on: boolean, title: string, desc: ReactNode) => (
    <label className={cls("export-choice", replace === on && "export-choice--on")}>
      <input type="radio" name="import-mode" checked={replace === on} onChange={() => setReplace(on)} disabled={busy} />
      <span>
        <span className="export-choice__title">{title}</span>
        <span className="export-choice__desc">{desc}</span>
      </span>
    </label>
  );

  const action = !advanced ? "Apply settings" : !preview ? "Open" : replace ? "Replace…" : "Merge";

  return (
    <Modal
      title={advanced ? "Import all data" : "Import settings"}
      onClose={close}
      width={540}
      danger={!!preview && replace}
      footer={
        <>
          <button className="btn" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button
            className={cls("btn", preview && replace ? "btn--danger" : "btn--primary")}
            onClick={() => submit()}
            disabled={busy || (!advanced && nChanges === 0)}
          >
            {busy ? (preview ? "Importing…" : "Opening…") : action}
          </button>
        </>
      }
    >
      <form onSubmit={submit}>
        <div className="import-info">
          <div>
            <span className="muted">File</span> <span className="mono">{info.fileName}</span>
          </div>
          <div>
            <span className="muted">Exported</span> {when && !isNaN(when.getTime()) ? when.toLocaleString() : "—"}
            {info.appVersion && <span className="muted"> · Hi-Way {info.appVersion}</span>}
          </div>
          <div>
            <span className="muted">Holds</span>{" "}
            {advanced ? `settings, ${info.contains ? describeContents(info.contains) : "encrypted vault data"}` : "settings only"}
          </div>
        </div>

        {!advanced && (
          <>
            <div className="hint">These settings would change. Saved data is not touched.</div>
            <SettingsChanges changes={settingsChanges} />
          </>
        )}

        {advanced && !preview && (
          <label className="field">
            <span className="field__label">Export password of this file</span>
            <input
              className="input"
              type="password"
              value={pw}
              onChange={(e) => (setPw(e.target.value), setErr(null))}
              disabled={busy}
              data-autofocus
            />
          </label>
        )}

        {advanced && preview && (
          <>
            <div className="export-choices">
              {mode(
                false,
                "Merge",
                <>
                  Adds {describeCounts(preview.mergeAdds)}.
                  {preview.mergeKeeps > 0 &&
                    ` ${plural(preview.mergeKeeps, "session")} in the file ${preview.mergeKeeps === 1 ? "is" : "are"} here already and stay${preview.mergeKeeps === 1 ? "s" : ""} as ${preview.mergeKeeps === 1 ? "it is" : "they are"}.`}{" "}
                  Nothing here is changed or removed.
                </>,
              )}
              {mode(
                true,
                "Replace",
                <>
                  The saved data becomes exactly what the file holds: {describeCounts(preview.replaceHolds)}.
                  {describeCounts(preview.replaceRemoves, "") && (
                    <span className="text-danger"> Removes {describeCounts(preview.replaceRemoves)} that the file does not have.</span>
                  )}
                </>,
              )}
            </div>
            <ActingList acting={preview.acting} replace={replace} />
            <NetworkList paths={preview.networkPaths} replace={replace} />
            <div className="hint">
              {vaultMode === "password"
                ? "Your master password stays as it is; the imported data is protected by it."
                : "How the vault is protected stays as it is (your Windows account)."}
            </div>
            {info.settings && nChanges > 0 && (
              <>
                <label className="check">
                  <input type="checkbox" checked={withSettings} onChange={(e) => setWithSettings(e.target.checked)} disabled={busy} />
                  Also apply the settings from this file
                </label>
                {withSettings && <SettingsChanges changes={settingsChanges} />}
              </>
            )}
          </>
        )}
        {err && <div className="form-error">{err}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** Asks for a backup file (the backend shows the dialog), then shows what it holds. */
export async function openImportDialog() {
  let info: ImportInfo | null;
  try {
    info = await importPick();
  } catch (e) {
    return toast.error("Cannot import this file", e);
  }
  if (!info) return; // cancelled
  const picked = info;
  // however the dialog goes away (Cancel, ✕, Esc, done), the backend forgets the file's data
  const forget = () => void (picked.token && importCancel(picked.token).catch(() => {}));
  openModal(
    (close) => <ImportDialog info={picked} close={() => (forget(), close())} />,
    forget,
  );
}
