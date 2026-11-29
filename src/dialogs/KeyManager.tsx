import { useCallback, useEffect, useRef, useState } from "react";
import { type KeyAlgorithm, type KeyInfo, keyGenerate, keyInspect, keyInstall, keyListDefault } from "../api";
import { copyText, errMsg } from "../lib/util";
import { getApp, useApp } from "../state/app";
import { openModal, toast } from "../state/ui";
import { Modal } from "./Modal";
import { getKeyDir } from "./SessionEditor";

const ALGOS: { key: KeyAlgorithm; label: string; file: string }[] = [
  { key: "ed25519", label: "Ed25519 (recommended)", file: "id_ed25519" },
  { key: "ecdsa-p256", label: "ECDSA P-256", file: "id_ecdsa" },
  { key: "rsa-4096", label: "RSA 4096", file: "id_rsa" },
];

function joinDir(dir: string, file: string) {
  const sep = dir.includes("\\") ? "\\" : "/";
  return dir.endsWith(sep) ? dir + file : dir + sep + file;
}

function copy(text: string, what = "Public key") {
  void copyText(text).then((ok) => (ok ? toast.success(`${what} copied`) : toast.error("Clipboard unavailable")));
}

function installKey(publicKey: string) {
  openModal((close) => <InstallBody publicKey={publicKey} close={close} />);
}

function InstallBody({ publicKey, close }: { publicKey: string; close: () => void }) {
  const allConns = useApp((s) => s.connections);
  const conns = Object.values(allConns).filter((c) => c.status === "connected");
  const [connId, setConnId] = useState(conns[0]?.connId ?? "");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!connId) return;
    setBusy(true);
    try {
      await keyInstall(connId, publicKey);
      toast.success("Key installed", `Appended to ~/.ssh/authorized_keys on ${getApp().connections[connId]?.label}`);
      close();
    } catch (e) {
      toast.error("Key install failed", e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Install public key to server"
      onClose={close}
      width={460}
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn btn--primary" disabled={!connId || busy} onClick={() => void go()}>
            Install
          </button>
        </>
      }
    >
      {conns.length ? (
        <label className="field">
          <span className="field__label">Open connection</span>
          <select className="input" value={connId} onChange={(e) => setConnId(e.target.value)}>
            {conns.map((c) => (
              <option key={c.connId} value={c.connId}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <div className="form-error">No open connections. Connect to the server first (e.g. with a password), then install the key.</div>
      )}
      <div className="hint">The key is appended to ~/.ssh/authorized_keys (created with safe permissions if missing; duplicates are skipped).</div>
      <pre className="pubkey">{publicKey}</pre>
    </Modal>
  );
}

function KeyManagerBody({ close }: { close: () => void }) {
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [listErr, setListErr] = useState<string | null>(null);
  const [dir, setDir] = useState<string | null>(null);

  const [algo, setAlgo] = useState<KeyAlgorithm>("ed25519");
  const [path, setPath] = useState("");
  const [pathTouched, setPathTouched] = useState(false);
  const [comment, setComment] = useState("hi-way");
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [exists, setExists] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<KeyInfo | null>(null);
  const [genErr, setGenErr] = useState<string | null>(null);
  const checkTimer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setKeys(await keyListDefault());
      setListErr(null);
    } catch (e) {
      setListErr(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void getKeyDir().then((d) => {
      setDir(d);
      if (d) setPath((p) => p || joinDir(d, "id_ed25519"));
    });
  }, [refresh]);

  // default file name follows the algorithm until the user edits the path
  useEffect(() => {
    if (!pathTouched && dir) setPath(joinDir(dir, ALGOS.find((a) => a.key === algo)!.file));
  }, [algo, dir, pathTouched]);

  // existence check (listed keys or inspectable file)
  useEffect(() => {
    setOverwrite(false);
    if (checkTimer.current) clearTimeout(checkTimer.current);
    if (!path) return setExists(false);
    const listed = keys.some((k) => k.privatePath === path || k.publicPath === path);
    if (listed) return setExists(true);
    checkTimer.current = window.setTimeout(() => {
      keyInspect(path)
        .then(() => setExists(true))
        .catch(() => setExists(false));
    }, 300);
  }, [path, keys]);

  const mismatch = pass !== pass2;

  const generate = async () => {
    setGenErr(null);
    if (!path.trim()) return setGenErr("Choose a file path");
    if (mismatch) return setGenErr("Passphrases do not match");
    if (exists && !overwrite) return setGenErr("A key already exists at this path — tick “Overwrite” to replace it");
    setBusy(true);
    try {
      const info = await keyGenerate(algo, path.trim(), comment.trim(), pass ? pass : null, overwrite);
      setResult(info);
      setPass("");
      setPass2("");
      toast.success("Key pair generated", info.privatePath);
      void refresh();
    } catch (e) {
      setGenErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="SSH keys" onClose={close} width={700} footer={<button className="btn" onClick={close}>Close</button>}>
      <div className="section-head">
        <h4>Keys in {dir ?? "~/.ssh"}</h4>
        <button className="btn btn--sm btn--ghost" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
      {listErr && <div className="form-error">{listErr}</div>}
      <table className="table keys-table">
        <thead>
          <tr>
            <th>Type</th>
            <th>File</th>
            <th>Fingerprint</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k.privatePath || k.publicPath}>
              <td>
                <span className={k.algorithm.includes("ed25519") ? "badge badge--ok" : "badge"}>{k.algorithm.replace(/^ssh-/, "")}</span>
                {k.encrypted && <span className="badge" title="Protected by a passphrase">🔒</span>}
              </td>
              <td className="mono ellipsis" title={k.privatePath}>
                {k.privatePath.split(/[\\/]/).pop()}
              </td>
              <td className="mono ellipsis fingerprint" title={k.fingerprint}>
                {k.fingerprint}
              </td>
              <td className="right nowrap">
                <button className="btn btn--sm" onClick={() => copy(k.publicKey)} disabled={!k.publicKey}>
                  Copy pub
                </button>{" "}
                <button className="btn btn--sm" onClick={() => installKey(k.publicKey)} disabled={!k.publicKey}>
                  Install…
                </button>
              </td>
            </tr>
          ))}
          {!keys.length && (
            <tr>
              <td colSpan={4} className="muted center">
                {loading ? "Loading…" : "No keys found"}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <h4>Generate a new key pair</h4>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void generate();
        }}
      >
        <label className="field">
          <span className="field__label">Algorithm</span>
          <select className="input" value={algo} onChange={(e) => setAlgo(e.target.value as KeyAlgorithm)}>
            {ALGOS.map((a) => (
              <option key={a.key} value={a.key}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label">Comment</span>
          <input className="input" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="user@machine" />
        </label>
        <label className="field field--wide">
          <span className="field__label">Private key path (public key: same path + .pub)</span>
          <input
            className="input mono"
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              setPathTouched(true);
            }}
            spellCheck={false}
          />
        </label>
        {exists && (
          <div className="field--wide warn-box">
            ⚠ A key already exists at this path.
            <label className="check">
              <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> Overwrite existing key (the old key is lost)
            </label>
          </div>
        )}
        <label className="field">
          <span className="field__label">Passphrase (optional)</span>
          <input className="input" type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />
        </label>
        <label className="field">
          <span className="field__label">Confirm passphrase</span>
          <input className={mismatch && pass2 ? "input input--err" : "input"} type="password" value={pass2} onChange={(e) => setPass2(e.target.value)} autoComplete="new-password" />
        </label>
        {genErr && <div className="form-error field--wide">{genErr}</div>}
        <div className="field--wide">
          <button className="btn btn--primary" type="submit" disabled={busy || (exists && !overwrite)}>
            {busy ? "Generating…" : "Generate"}
          </button>
        </div>
      </form>

      {result && (
        <div className="key-result">
          <div className="key-info">
            <span className="badge badge--ok">{result.algorithm}</span>
            <span className="mono fingerprint">{result.fingerprint}</span>
          </div>
          <pre className="pubkey">{result.publicKey}</pre>
          <div className="input-row">
            <button className="btn btn--sm" onClick={() => copy(result.publicKey)}>
              Copy public key
            </button>
            <button className="btn btn--sm" onClick={() => copy(result.fingerprint, "Fingerprint")}>
              Copy fingerprint
            </button>
            <button className="btn btn--sm btn--primary" onClick={() => installKey(result.publicKey)}>
              Install to server…
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function openKeyManager() {
  openModal((close) => <KeyManagerBody close={close} />);
}
