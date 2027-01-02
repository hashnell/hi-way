import { useEffect, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { editorsList } from "../api";
import { cls } from "../lib/util";
import { editorLabel } from "../state/editor";
import { lockNow } from "../state/lock";
import { DEFAULT_FONT, DEFAULT_SETTINGS, MAX_AUTO_LOCK, MAX_TRANSFERS, MAX_WORD_LIST, comboFromEvent, useSettings } from "../state/settings";
import { useVault } from "../state/vault";
import { ZOOM_LEVELS, setZoom } from "../state/zoom";
import { openExportDialog } from "./ExportDialog";
import { openImportDialog } from "./ImportDialog";
import { openMasterPasswordDialog } from "./VaultDialogs";
import { openModal, toast } from "../state/ui";
import { THEMES, getTheme } from "../terminal/themes";
import { Modal } from "./Modal";

function PrefixCapture({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [capturing, setCapturing] = useState(false);
  return (
    <div className="input-row">
      <button
        type="button"
        className={cls("input", "key-capture", capturing && "key-capture--on")}
        onClick={() => setCapturing(true)}
        onBlur={() => setCapturing(false)}
        onKeyDown={(e) => {
          if (!capturing) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") return setCapturing(false);
          const combo = comboFromEvent(e);
          if (!combo) return;
          onChange(combo);
          setCapturing(false);
        }}
      >
        {capturing ? "Press a key combination…" : <kbd>{value}</kbd>}
      </button>
      <button type="button" className="btn btn--sm btn--ghost" onClick={() => onChange("Ctrl+B")}>
        Reset
      </button>
    </div>
  );
}

/** A whole number. The field can be empty or out of range while typing; only good values are taken. */
function NumberField(props: { value: number; min: number; max: number; disabled?: boolean; label?: string; onChange: (n: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <input
      className="input input--number"
      type="number"
      min={props.min}
      max={props.max}
      step={1}
      aria-label={props.label}
      disabled={props.disabled}
      value={text ?? String(props.value)}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== "" && Number.isInteger(n) && n >= props.min && n <= props.max) props.onChange(n);
      }}
      onBlur={() => {
        if (text !== null && text !== "" && Number.isFinite(Number(text)))
          props.onChange(Math.max(props.min, Math.min(props.max, Math.round(Number(text)))));
        setText(null);
      }}
    />
  );
}

const CHOOSE = "choose";

/** Notepad, the editors found on this PC, or any other program. */
function EditorField({ value, onChange }: { value: string; onChange: (path: string) => void }) {
  const [found, setFound] = useState<string[]>([]);
  useEffect(() => {
    editorsList().then(setFound, () => {});
  }, []);
  const choose = async () => {
    try {
      const picked = await openFileDialog({ title: "Choose an editor", multiple: false, directory: false, filters: [{ name: "Programs", extensions: ["exe"] }] });
      if (typeof picked !== "string" || !picked) return;
      if (/\.exe$/i.test(picked)) onChange(picked);
      else toast.warn("Choose a program (.exe)", picked);
    } catch (e) {
      toast.error("File picker unavailable", e);
    }
  };
  const paths = found.some((p) => p.toLowerCase() === value.toLowerCase()) || !value ? found : [...found, value];
  const shown = paths.find((p) => p.toLowerCase() === value.toLowerCase()) ?? "";
  return (
    <label className="field field--wide">
      <span className="field__label">Edit files with</span>
      <span className="setting-line">
        <select className="input editor-select" value={shown} title={value || undefined} onChange={(e) => (e.target.value === CHOOSE ? void choose() : onChange(e.target.value))}>
          <option value="">Notepad</option>
          {paths.map((p) => (
            <option key={p} value={p}>
              {editorLabel(p)}
            </option>
          ))}
          <option value={CHOOSE}>Choose a program…</option>
        </select>
        <span className="hint">For a file on a server, every save is uploaded back.</span>
      </span>
    </label>
  );
}

const WORD_LISTS = [
  ["highlightRed", "Red", "red"],
  ["highlightYellow", "Yellow", "yellow"],
  ["highlightGreen", "Green", "green"],
] as const;

function SettingsBody({ close }: { close: () => void }) {
  const st = useSettings();
  const vaultMode = useVault((s) => s.mode);
  const preview = getTheme(st.theme).theme;
  return (
    <Modal title="Settings" onClose={close} width={560} footer={<>
      <button className="btn btn--ghost" onClick={() => st.reset()}>Restore defaults</button>
      <button className="btn btn--primary" onClick={close}>Done</button>
    </>}>
      <div className="form-grid">
        <h4 className="field--wide">Appearance</h4>
        <div className="field">
          <span className="field__label">Interface</span>
          <div className="radio-row">
            {(["dark", "light"] as const).map((m) => (
              <label key={m} className={cls("radio-pill", st.uiMode === m && "radio-pill--on")}>
                <input type="radio" checked={st.uiMode === m} onChange={() => st.set({ uiMode: m })} />
                {m === "dark" ? "Dark" : "Light"}
              </label>
            ))}
          </div>
        </div>
        <label className="field">
          <span className="field__label">Zoom (Ctrl+= / Ctrl+- / Ctrl+0)</span>
          <select className="input" value={st.uiZoom} onChange={(e) => setZoom(Number(e.target.value))}>
            {ZOOM_LEVELS.map((z) => (
              <option key={z} value={z}>
                {Math.round(z * 100)}%{z === 1 ? " (default)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label">Default terminal theme</span>
          <select className="input" value={st.theme} onChange={(e) => st.set({ theme: e.target.value })}>
            {THEMES.map((t) => (
              <option key={t.key} value={t.key}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <div className="field--wide theme-preview" style={{ background: preview.background, color: preview.foreground, fontFamily: st.fontFamily, fontSize: st.fontSize }}>
          <span style={{ color: preview.green }}>user@hi-way</span>:<span style={{ color: preview.blue }}>~/projects</span>$ ls{" "}
          <span style={{ color: preview.cyan }}>src</span> <span style={{ color: preview.yellow }}>build.sh</span>{" "}
          <span style={{ color: preview.red }}>error.log</span> <span style={{ color: preview.magenta }}>notes.md</span>
          <span className="theme-preview__cursor" style={{ background: preview.cursor }} />
        </div>
        <label className="field field--wide">
          <span className="field__label">Terminal font family</span>
          <div className="input-row">
            <input className="input mono" value={st.fontFamily} onChange={(e) => st.set({ fontFamily: e.target.value })} spellCheck={false} />
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => st.set({ fontFamily: DEFAULT_FONT })}>
              Default
            </button>
          </div>
        </label>
        <label className="field">
          <span className="field__label">Font size</span>
          <input className="input" type="number" min={8} max={32} value={st.fontSize} onChange={(e) => st.set({ fontSize: Math.max(8, Math.min(32, Number(e.target.value) || 14)) })} />
        </label>
        <label className="field">
          <span className="field__label">Scrollback lines</span>
          <input className="input" type="number" min={0} max={200000} step={1000} value={st.scrollback} onChange={(e) => st.set({ scrollback: Math.max(0, Number(e.target.value) || 0) })} />
        </label>

        <h4 className="field--wide">Coloured words</h4>
        <label className="check field--wide">
          <input type="checkbox" checked={st.highlight} onChange={(e) => st.set({ highlight: e.target.checked })} />
          Colour words like “error” and “warning” in terminal output
        </label>
        {st.highlight && (
          <div className="field field--wide word-lists">
            {WORD_LISTS.map(([key, label, colour]) => (
              <label key={key}>
                <span className="word-lists__label" style={{ color: preview[colour], background: preview.background }}>
                  {label}
                </span>
                <textarea className="input" rows={2} maxLength={MAX_WORD_LIST} value={st[key]} onChange={(e) => st.set({ [key]: e.target.value })} spellCheck={false} />
              </label>
            ))}
            <span className="word-lists__foot">
              <span className="hint">
                Separated by commas; whole words, in any case. “0 errors” stays plain, and so does text the program coloured itself.
              </span>
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => st.set(Object.fromEntries(WORD_LISTS.map(([key]) => [key, DEFAULT_SETTINGS[key]])))}
              >
                Default words
              </button>
            </span>
          </div>
        )}

        <h4 className="field--wide">Behaviour</h4>
        <label className="check field--wide">
          <input type="checkbox" checked={st.autoReconnect} onChange={(e) => st.set({ autoReconnect: e.target.checked })} />
          Reconnect by itself after a network drop or the PC's sleep (needs a saved password, a key or the SSH agent)
        </label>
        <label className="check field--wide">
          <input type="checkbox" checked={st.restoreTabs} onChange={(e) => st.set({ restoreTabs: e.target.checked })} />
          Reopen the last tabs at the next start (each one connects when you open it)
        </label>
        <label className="check field--wide">
          <input type="checkbox" checked={st.copyOnSelect} onChange={(e) => st.set({ copyOnSelect: e.target.checked })} />
          Copy on select
        </label>
        <label className="check field--wide">
          <input type="checkbox" checked={st.cursorBlink} onChange={(e) => st.set({ cursorBlink: e.target.checked })} />
          Blinking cursor
        </label>
        <label className="check field--wide">
          <input type="checkbox" checked={st.confirmOnClose} onChange={(e) => st.set({ confirmOnClose: e.target.checked })} />
          Confirm before closing panes / tabs with running shells, or quitting with connections or shells open
        </label>
        <label className="check field--wide">
          <input type="checkbox" checked={st.confirmMultilinePaste} onChange={(e) => st.set({ confirmMultilinePaste: e.target.checked })} />
          Confirm before pasting several lines into a shell that would run them right away
        </label>
        <label className="field">
          <span className="field__label">Right click in terminal</span>
          <select className="input" value={st.rightClick} onChange={(e) => st.set({ rightClick: e.target.value as "menu" | "paste" })}>
            <option value="menu">Context menu</option>
            <option value="paste">Copy selection / paste (Shift = menu)</option>
          </select>
        </label>
        <div className="field">
          <span className="field__label">Prefix key (tmux-style)</span>
          <PrefixCapture value={st.prefixKey} onChange={(v) => st.set({ prefixKey: v })} />
        </div>
        <label className="field">
          <span className="field__label">Sidebar width</span>
          <input className="input" type="number" min={180} max={480} value={st.sidebarWidth} onChange={(e) => st.set({ sidebarWidth: Math.max(180, Math.min(480, Number(e.target.value) || 250)) })} />
        </label>

        <h4 className="field--wide">File transfer (SFTP)</h4>
        <label className="field field--wide">
          <span className="field__label">Transfers at once</span>
          <span className="setting-line">
            <NumberField value={st.maxTransfers} min={1} max={MAX_TRANSFERS} onChange={(n) => st.set({ maxTransfers: n })} />
            <span className="hint">
              Files and folders uploaded or downloaded at the same time, 1–{MAX_TRANSFERS}; the rest wait. A folder counts as one.
            </span>
          </span>
        </label>
        <EditorField value={st.editorPath} onChange={(editorPath) => st.set({ editorPath })} />

        <h4 className="field--wide">Security</h4>
        <div className="field field--wide">
          <span className="field__label">Saved data (sessions, passwords, bookmarks, snippets, notes, history)</span>
          <div className="vault-setting">
            <span>
              {vaultMode === "password"
                ? "Encrypted — unlocked with your master password (and Windows account)."
                : "Encrypted — opens with your Windows account. No master password."}
            </span>
            <span className="vault-setting__actions">
              {vaultMode === "password" ? (
                <>
                  <button type="button" className="btn btn--sm" onClick={() => openMasterPasswordDialog("change")}>
                    Change…
                  </button>
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => openMasterPasswordDialog("remove")}>
                    Remove…
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn--sm btn--primary" onClick={() => openMasterPasswordDialog("set")}>
                  Set master password…
                </button>
              )}
            </span>
          </div>
        </div>
        <div className="field field--wide">
          <span className="field__label">Lock automatically after (minutes)</span>
          <span className="setting-line">
            <NumberField
              label="Lock automatically after (minutes)"
              value={st.autoLockMinutes}
              min={0}
              max={MAX_AUTO_LOCK}
              disabled={vaultMode !== "password"}
              onChange={(n) => st.set({ autoLockMinutes: n })}
            />
            <span className="hint">
              {vaultMode === "password"
                ? "Without a key press or mouse movement in Hi-Way. 0 = never. Connections and transfers keep running."
                : "Needs a master password: without one the vault opens by itself."}
            </span>
            <button type="button" className="btn btn--sm" disabled={vaultMode !== "password"} title="Ctrl+Shift+L" onClick={() => void lockNow()}>
              Lock now
            </button>
          </span>
        </div>

        <h4 className="field--wide">Updates</h4>
        <label className="check field--wide">
          <input type="checkbox" checked={st.checkUpdates} onChange={(e) => st.set({ checkUpdates: e.target.checked })} />
          Ask GitHub once a day whether there is a new version (nothing is downloaded by itself)
        </label>

        <h4 className="field--wide">Backup</h4>
        <div className="field field--wide">
          <div className="vault-setting">
            <span>Export the settings alone, or everything including the vault, to a JSON file — or import one.</span>
            <span className="vault-setting__actions">
              <button type="button" className="btn btn--sm" onClick={() => openExportDialog()}>
                Export…
              </button>
              <button type="button" className="btn btn--sm" onClick={() => void openImportDialog()}>
                Import…
              </button>
            </span>
          </div>
        </div>
      </div>
    </Modal>
  );
}

export function openSettings() {
  openModal((close) => <SettingsBody close={close} />);
}
