import { useEffect, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { type AuthMethod, type ForwardSpec, type KeyInfo, type SessionProfile, keyDefaultDir, keyInspect } from "../api";
import { forwardExposure } from "../lib/forwards";
import { cls, errMsg, uuid } from "../lib/util";
import { getApp } from "../state/app";
import { connectAndOpen } from "../state/connect";
import { newSessionTemplate, saveSession } from "../state/sessions";
import { openModal, toast } from "../state/ui";
import { THEMES } from "../terminal/themes";
import { Modal } from "./Modal";

export const COLOR_TAGS = ["#e5534b", "#f0883e", "#f5b82e", "#57ab5a", "#39c5bb", "#539bf5", "#b083f0", "#e275ad", "#8b949e"];

let keyDirCache: string | null = null;
export async function getKeyDir(): Promise<string | null> {
  if (keyDirCache) return keyDirCache;
  try {
    keyDirCache = await keyDefaultDir();
  } catch {
    keyDirCache = null;
  }
  return keyDirCache;
}

type SecretAction = "keep" | "set" | "clear";

function folderOptions() {
  const { folders } = getApp();
  const out: { id: string; label: string }[] = [];
  const walk = (pid: string | null, depth: number, seen: Set<string>) => {
    for (const f of folders.filter((x) => x.parentId === pid).sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(f.id)) continue;
      out.push({ id: f.id, label: `${"  ".repeat(depth)}${f.name}` });
      walk(f.id, depth + 1, new Set([...seen, f.id]));
    }
  };
  walk(null, 0, new Set());
  return out;
}

function SecretField(props: {
  label: string;
  has: boolean;
  action: SecretAction;
  setAction: (a: SecretAction) => void;
  value: string;
  setValue: (v: string) => void;
  disabled?: boolean;
}) {
  if (props.has && props.action === "keep") {
    return (
      <div className="field">
        <span className="field__label">{props.label}</span>
        <div className="input-row">
          <span className="secret-saved">••• saved</span>
          <button type="button" className="btn btn--sm" onClick={() => props.setAction("set")}>
            Replace
          </button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => props.setAction("clear")}>
            Clear
          </button>
        </div>
      </div>
    );
  }
  if (props.has && props.action === "clear") {
    return (
      <div className="field">
        <span className="field__label">{props.label}</span>
        <div className="input-row">
          <span className="muted">Saved {props.label.toLowerCase()} will be removed.</span>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => props.setAction("keep")}>
            Undo
          </button>
        </div>
      </div>
    );
  }
  return (
    <label className="field">
      <span className="field__label">{props.label}</span>
      <div className="input-row">
        <input
          className="input"
          type="password"
          value={props.value}
          disabled={props.disabled}
          autoComplete="new-password"
          placeholder={props.disabled ? "enable “Save secrets” to store" : "leave empty to be asked when connecting"}
          onChange={(e) => {
            props.setValue(e.target.value);
            if (props.action !== "set") props.setAction("set");
          }}
        />
        {props.has && (
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => (props.setAction("keep"), props.setValue(""))}>
            Keep saved
          </button>
        )}
      </div>
    </label>
  );
}

type TabKey = "general" | "auth" | "terminal" | "forwards" | "advanced";

function SessionEditorBody({ initial, isNew, close }: { initial: SessionProfile; isNew: boolean; close: () => void }) {
  const [s, setS] = useState<SessionProfile>({ ...initial, forwards: [...(initial.forwards ?? [])], term: { ...(initial.term ?? {}) } });
  const [tab, setTab] = useState<TabKey>("general");
  const [pwAction, setPwAction] = useState<SecretAction>(initial.hasPassword ? "keep" : "set");
  const [ppAction, setPpAction] = useState<SecretAction>(initial.hasPassphrase ? "keep" : "set");
  const [password, setPassword] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [keyInfo, setKeyInfo] = useState<KeyInfo | null>(null);
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const sessions = getApp().sessions.filter((x) => x.id !== s.id);
  const folders = folderOptions();

  const up = (p: Partial<SessionProfile>) => setS((cur) => ({ ...cur, ...p }));
  const upTerm = (p: Partial<NonNullable<SessionProfile["term"]>>) => setS((cur) => ({ ...cur, term: { ...cur.term, ...p } }));

  const inspect = async (path: string | null | undefined) => {
    setKeyInfo(null);
    setKeyErr(null);
    if (!path) return;
    try {
      setKeyInfo(await keyInspect(path));
    } catch (e) {
      setKeyErr(errMsg(e));
    }
  };

  useEffect(() => {
    if (initial.auth === "key" && initial.keyPath) void inspect(initial.keyPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickKey = async () => {
    const dir = await getKeyDir();
    try {
      const picked = await openFileDialog({
        title: "Select private key",
        multiple: false,
        directory: false,
        defaultPath: s.keyPath || dir || undefined,
      });
      if (typeof picked === "string" && picked) {
        up({ keyPath: picked });
        void inspect(picked);
      }
    } catch (e) {
      toast.error("File picker unavailable", e);
    }
  };

  const validate = () => {
    const e: Record<string, string> = {};
    if (!s.host.trim()) e.host = "Host is required";
    if (!s.username.trim()) e.username = "Username is required";
    if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) e.port = "Port must be 1–65535";
    if (s.auth === "key" && !s.keyPath?.trim()) e.keyPath = "Choose a private key file";
    s.forwards.forEach((f, i) => {
      if (!f.bindPort && f.bindPort !== 0) e[`fw${i}`] = "Bind port required";
      if (f.kind !== "dynamic" && (!f.destHost || !f.destPort)) e[`fw${i}`] = "Destination host/port required";
    });
    setErrors(e);
    if (e.host || e.username || e.port) setTab("general");
    else if (e.keyPath) setTab("auth");
    else if (Object.keys(e).some((k) => k.startsWith("fw"))) setTab("forwards");
    return !Object.keys(e).length;
  };

  const save = async (andConnect: boolean) => {
    if (!validate()) return;
    const profile: SessionProfile = {
      ...s,
      name: s.name.trim() || `${s.username}@${s.host}`,
      host: s.host.trim(),
      username: s.username.trim(),
      keyPath: s.auth === "key" ? s.keyPath?.trim() || null : s.keyPath || null,
      startupCommand: s.startupCommand?.trim() || null,
      term: Object.fromEntries(Object.entries(s.term ?? {}).filter(([, v]) => v !== "" && v != null && !Number.isNaN(v))),
    };
    // secrets: undefined = keep, "" = clear, value = set
    let pw: string | undefined;
    let pp: string | undefined;
    if (!profile.savePassword) {
      pw = initial.hasPassword ? "" : undefined;
      pp = initial.hasPassphrase ? "" : undefined;
    } else {
      pw = pwAction === "clear" ? "" : pwAction === "set" && password ? password : undefined;
      pp = ppAction === "clear" ? "" : ppAction === "set" && passphrase ? passphrase : undefined;
    }
    setSaving(true);
    try {
      const saved = await saveSession(profile, pw, pp);
      close();
      toast.success(isNew ? "Session created" : "Session saved");
      // The backend drops a saved password when the session now points elsewhere (host/port/user).
      if (initial.hasPassword && pw === undefined && !saved.hasPassword)
        toast.warn("Saved password removed", "The host, port or user changed — you'll be asked for the password on the next connect.");
      if (andConnect) void connectAndOpen({ sessionId: saved.id });
    } catch (e) {
      toast.error("Could not save session", e);
    } finally {
      setSaving(false);
    }
  };

  const setFw = (i: number, p: Partial<ForwardSpec>) =>
    setS((cur) => ({ ...cur, forwards: cur.forwards.map((f, j) => (j === i ? { ...f, ...p } : f)) }));

  const numOrUndef = (v: string) => (v === "" ? undefined : Number(v));

  const tabs: [TabKey, string][] = [
    ["general", "General"],
    ["auth", "Authentication"],
    ["terminal", "Terminal"],
    ["forwards", `Port forwards${s.forwards.length ? ` (${s.forwards.length})` : ""}`],
    ["advanced", "Advanced"],
  ];

  return (
    <Modal
      title={isNew ? "New session" : `Edit session — ${initial.name || initial.host}`}
      onClose={close}
      width={640}
      className="session-editor"
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn" disabled={saving} onClick={() => void save(true)}>
            Save &amp; connect
          </button>
          <button className="btn btn--primary" disabled={saving} onClick={() => void save(false)}>
            Save
          </button>
        </>
      }
    >
      <div className="seg-tabs">
        {tabs.map(([k, l]) => (
          <button key={k} className={cls("seg-tab", tab === k && "seg-tab--on")} onClick={() => setTab(k)} type="button">
            {l}
          </button>
        ))}
      </div>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void save(false);
        }}
      >
        <button type="submit" hidden />
        {tab === "general" && (
          <>
            <label className="field field--wide">
              <span className="field__label">Name</span>
              <input className="input" value={s.name} onChange={(e) => up({ name: e.target.value })} placeholder="e.g. prod-web-01" data-autofocus />
            </label>
            <label className="field field--wide">
              <span className="field__label">Folder</span>
              <select className="input" value={s.folderId ?? ""} onChange={(e) => up({ folderId: e.target.value || null })}>
                <option value="">(top level)</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="field-row field--wide">
              <label className="field" style={{ flex: 3 }}>
                <span className="field__label">Host</span>
                <input className={cls("input", errors.host && "input--err")} value={s.host} onChange={(e) => up({ host: e.target.value })} placeholder="hostname or IP" spellCheck={false} />
                {errors.host && <span className="form-error">{errors.host}</span>}
              </label>
              <label className="field" style={{ flex: 1 }}>
                <span className="field__label">Port</span>
                <input className={cls("input", errors.port && "input--err")} type="number" min={1} max={65535} value={s.port} onChange={(e) => up({ port: Number(e.target.value) })} />
                {errors.port && <span className="form-error">{errors.port}</span>}
              </label>
            </div>
            <label className="field field--wide">
              <span className="field__label">Username</span>
              <input className={cls("input", errors.username && "input--err")} value={s.username} onChange={(e) => up({ username: e.target.value })} spellCheck={false} autoCapitalize="off" />
              {errors.username && <span className="form-error">{errors.username}</span>}
            </label>
            <div className="field field--wide">
              <span className="field__label">Color tag</span>
              <div className="swatches">
                <button type="button" className={cls("swatch", "swatch--none", !s.colorTag && "swatch--on")} onClick={() => up({ colorTag: null })} title="None" />
                {COLOR_TAGS.map((c) => (
                  <button type="button" key={c} className={cls("swatch", s.colorTag === c && "swatch--on")} style={{ background: c }} onClick={() => up({ colorTag: c })} title={c} />
                ))}
              </div>
            </div>
            <label className="check field--wide">
              <input type="checkbox" checked={!!s.production} onChange={(e) => up({ production: e.target.checked })} />
              Production server: red frame, and ask before every paste, snippet and broadcast
            </label>
          </>
        )}

        {tab === "auth" && (
          <>
            <div className="field field--wide">
              <span className="field__label">Method</span>
              <div className="radio-row">
                {(
                  [
                    ["password", "Password"],
                    ["key", "Private key"],
                    ["agent", "SSH agent"],
                  ] as [AuthMethod, string][]
                ).map(([k, l]) => (
                  <label key={k} className={cls("radio-pill", s.auth === k && "radio-pill--on")}>
                    <input type="radio" name="auth" checked={s.auth === k} onChange={() => up({ auth: k })} />
                    {l}
                  </label>
                ))}
              </div>
            </div>
            {s.auth === "key" && (
              <div className="field field--wide">
                <span className="field__label">Private key file</span>
                <div className="input-row">
                  <input
                    className={cls("input mono", errors.keyPath && "input--err")}
                    value={s.keyPath ?? ""}
                    onChange={(e) => up({ keyPath: e.target.value })}
                    onBlur={() => void inspect(s.keyPath)}
                    placeholder="~/.ssh/id_ed25519"
                    spellCheck={false}
                  />
                  <button type="button" className="btn btn--sm" onClick={() => void pickKey()}>
                    Browse…
                  </button>
                </div>
                {errors.keyPath && <span className="form-error">{errors.keyPath}</span>}
                {keyInfo && (
                  <div className="key-info">
                    <span className={cls("badge", keyInfo.algorithm.includes("ed25519") && "badge--ok")}>{keyInfo.algorithm}</span>
                    {keyInfo.encrypted && <span className="badge">encrypted</span>}
                    <span className="mono fingerprint">{keyInfo.fingerprint}</span>
                  </div>
                )}
                {keyErr && <span className="form-error">Could not read key: {keyErr}</span>}
                <span className="hint">Ed25519 keys are recommended. RSA and ECDSA keys in OpenSSH format are supported as well.</span>
              </div>
            )}
            {s.auth === "agent" && (
              <div className="hint field--wide">Keys are taken from the running SSH agent (OpenSSH agent / Pageant).</div>
            )}
            {s.auth !== "agent" && (
              <>
                <label className="check field--wide">
                  <input type="checkbox" checked={s.savePassword} onChange={(e) => up({ savePassword: e.target.checked })} />
                  Save secrets (stored by the backend; never shown again)
                </label>
                {s.auth === "password" && (
                  <SecretField
                    label="Password"
                    has={!!initial.hasPassword}
                    action={pwAction}
                    setAction={setPwAction}
                    value={password}
                    setValue={setPassword}
                    disabled={!s.savePassword}
                  />
                )}
                {s.auth === "key" && (
                  <SecretField
                    label="Key passphrase"
                    has={!!initial.hasPassphrase}
                    action={ppAction}
                    setAction={setPpAction}
                    value={passphrase}
                    setValue={setPassphrase}
                    disabled={!s.savePassword}
                  />
                )}
              </>
            )}
          </>
        )}

        {tab === "terminal" && (
          <>
            <div className="hint field--wide">Leave empty to use the defaults from Settings.</div>
            <label className="field">
              <span className="field__label">Theme</span>
              <select className="input" value={s.term?.theme ?? ""} onChange={(e) => upTerm({ theme: e.target.value || undefined })}>
                <option value="">(default)</option>
                {THEMES.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field__label">Font size</span>
              <input className="input" type="number" min={8} max={32} value={s.term?.fontSize ?? ""} onChange={(e) => upTerm({ fontSize: numOrUndef(e.target.value) })} placeholder="default" />
            </label>
            <label className="field field--wide">
              <span className="field__label">Font family</span>
              <input className="input" value={s.term?.fontFamily ?? ""} onChange={(e) => upTerm({ fontFamily: e.target.value || undefined })} placeholder="default" spellCheck={false} />
            </label>
            <label className="field">
              <span className="field__label">Scrollback lines</span>
              <input className="input" type="number" min={0} max={200000} step={1000} value={s.term?.scrollback ?? ""} onChange={(e) => upTerm({ scrollback: numOrUndef(e.target.value) })} placeholder="default" />
            </label>
          </>
        )}

        {tab === "forwards" && (
          <div className="field--wide">
            <table className="table fw-table">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Bind host</th>
                  <th>Port</th>
                  <th>Dest host</th>
                  <th>Port</th>
                  <th title="Start automatically on connect">Auto</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {s.forwards.map((f, i) => (
                  <tr key={f.id} className={errors[`fw${i}`] ? "row-err" : undefined} title={errors[`fw${i}`]}>
                    <td>
                      <select className="input input--sm" value={f.kind} onChange={(e) => setFw(i, { kind: e.target.value as ForwardSpec["kind"] })}>
                        <option value="local">Local (-L)</option>
                        <option value="remote">Remote (-R)</option>
                        <option value="dynamic">Dynamic (-D)</option>
                      </select>
                    </td>
                    <td>
                      <input className="input input--sm" value={f.bindHost} onChange={(e) => setFw(i, { bindHost: e.target.value })} />
                    </td>
                    <td>
                      <input className="input input--sm num" type="number" value={f.bindPort} onChange={(e) => setFw(i, { bindPort: Number(e.target.value) })} />
                    </td>
                    <td>
                      <input className="input input--sm" disabled={f.kind === "dynamic"} value={f.destHost ?? ""} onChange={(e) => setFw(i, { destHost: e.target.value })} placeholder={f.kind === "dynamic" ? "SOCKS" : "host"} />
                    </td>
                    <td>
                      <input className="input input--sm num" type="number" disabled={f.kind === "dynamic"} value={f.destPort ?? ""} onChange={(e) => setFw(i, { destPort: numOrUndef(e.target.value) })} />
                    </td>
                    <td className="center">
                      <input type="checkbox" checked={f.autoStart} onChange={(e) => setFw(i, { autoStart: e.target.checked })} />
                    </td>
                    <td>
                      <button type="button" className="icon-btn" title="Remove" onClick={() => setS((cur) => ({ ...cur, forwards: cur.forwards.filter((_, j) => j !== i) }))}>
                        ✕
                      </button>
                    </td>
                  </tr>
                ))}
                {!s.forwards.length && (
                  <tr>
                    <td colSpan={7} className="muted center">
                      No port forwards
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() =>
                setS((cur) => ({
                  ...cur,
                  forwards: [...cur.forwards, { id: uuid(), kind: "local", bindHost: "127.0.0.1", bindPort: 8080, destHost: "127.0.0.1", destPort: 80, autoStart: true }],
                }))
              }
            >
              + Add forward
            </button>
            <div className="hint">
              Local: bind on this PC → destination as seen from the server. Remote: bind on the server → destination as seen from this PC. Dynamic: local SOCKS5 proxy.
            </div>
            {s.forwards.map((f, i) => {
              const w = forwardExposure(f);
              return w ? (
                <div key={f.id} className="form-error">
                  ⚠ Forward {i + 1}: {w}
                </div>
              ) : null;
            })}
          </div>
        )}

        {tab === "advanced" && (
          <>
            <label className="field field--wide">
              <span className="field__label">Jump host (ProxyJump)</span>
              <select className="input" value={s.jumpSessionId ?? ""} onChange={(e) => up({ jumpSessionId: e.target.value || null })}>
                <option value="">(none — connect directly)</option>
                {sessions.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name || x.host} — {x.username}@{x.host}:{x.port}
                  </option>
                ))}
              </select>
            </label>
            <label className="field field--wide">
              <span className="field__label">Startup command</span>
              <input className="input mono" value={s.startupCommand ?? ""} onChange={(e) => up({ startupCommand: e.target.value })} placeholder="e.g. cd /var/www && tmux attach || tmux" spellCheck={false} />
              <span className="hint">Sent to the first shell after it opens (not to duplicated panes).</span>
            </label>
          </>
        )}
      </form>
    </Modal>
  );
}

/** session=null → new session (optionally inside folderId). asNew → treat the given profile as a new session. */
export function openSessionEditor(session: SessionProfile | null, folderId?: string | null, asNew = false) {
  const initial = session ? { ...session } : newSessionTemplate(folderId ?? null);
  if (asNew) {
    initial.hasPassword = false;
    initial.hasPassphrase = false;
  }
  openModal((close) => <SessionEditorBody initial={initial} isNew={!session || asNew} close={close} />);
}
