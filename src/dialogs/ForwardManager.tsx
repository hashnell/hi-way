import { useCallback, useEffect, useState } from "react";
import { type ActiveForward, type ForwardKind, type ForwardSpec, forwardList, forwardStart, forwardStop } from "../api";
import { forwardExposure } from "../lib/forwards";
import { errMsg, uuid } from "../lib/util";
import { getApp, sessionForConn, useApp } from "../state/app";
import { openModal, toast } from "../state/ui";
import { Modal } from "./Modal";

function describe(spec: ForwardSpec, bound?: number) {
  const bind = `${spec.bindHost}:${bound ?? spec.bindPort}`;
  if (spec.kind === "dynamic") return `SOCKS ${bind}`;
  const dest = `${spec.destHost}:${spec.destPort}`;
  return spec.kind === "local" ? `${bind} → (server) ${dest}` : `(server) ${bind} → ${dest}`;
}

const KIND_LABEL: Record<ForwardKind, string> = { local: "Local", remote: "Remote", dynamic: "Dynamic" };

function ForwardManagerBody({ connId, close }: { connId: string; close: () => void }) {
  const conn = useApp((s) => s.connections[connId]);
  const [list, setList] = useState<ActiveForward[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<ForwardSpec>({
    id: uuid(),
    kind: "local",
    bindHost: "127.0.0.1",
    bindPort: 8080,
    destHost: "127.0.0.1",
    destPort: 80,
    autoStart: false,
  });
  const [busy, setBusy] = useState(false);
  const saved = sessionForConn(connId)?.forwards ?? [];

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setList(await forwardList(connId));
      setError(null);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [connId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const start = async (spec: ForwardSpec) => {
    setBusy(true);
    try {
      const af = await forwardStart(connId, spec);
      toast.success(`Forward started: ${describe(af.spec, af.boundPort)}`);
      await refresh();
      return true;
    } catch (e) {
      toast.error("Could not start forward", e);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const stop = async (id: string) => {
    try {
      await forwardStop(id);
      await refresh();
    } catch (e) {
      toast.error("Could not stop forward", e);
    }
  };

  const activeSpecIds = new Set(list.map((f) => f.spec.id));
  const live = conn?.status === "connected";

  return (
    <Modal title={`Port forwarding — ${conn?.label ?? connId}`} onClose={close} width={620} footer={<button className="btn" onClick={close}>Close</button>}>
      {!live && <div className="form-error">This connection is closed.</div>}
      <div className="section-head">
        <h4>Active forwards</h4>
        <button className="btn btn--sm btn--ghost" onClick={() => void refresh()} disabled={loading}>
          Refresh
        </button>
      </div>
      {error && <div className="form-error">{error}</div>}
      <table className="table">
        <thead>
          <tr>
            <th>Type</th>
            <th>Mapping</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((f) => (
            <tr key={f.forwardId}>
              <td>{KIND_LABEL[f.spec.kind]}</td>
              <td className="mono">{describe(f.spec, f.boundPort)}</td>
              <td className="right">
                <button className="btn btn--sm btn--danger-outline" onClick={() => void stop(f.forwardId)}>
                  Stop
                </button>
              </td>
            </tr>
          ))}
          {!list.length && (
            <tr>
              <td colSpan={3} className="muted center">
                {loading ? "Loading…" : "No active forwards"}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {saved.length > 0 && (
        <>
          <h4>Saved in session</h4>
          <table className="table">
            <tbody>
              {saved.map((f) => (
                <tr key={f.id}>
                  <td>{KIND_LABEL[f.kind]}</td>
                  <td className="mono">{describe(f)}</td>
                  <td className="right">
                    {activeSpecIds.has(f.id) ? (
                      <span className="badge badge--ok">running</span>
                    ) : (
                      <button className="btn btn--sm" disabled={!live || busy} onClick={() => void start(f)}>
                        Start
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h4>New forward</h4>
      <form
        className="fw-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await start(form)) setForm((f) => ({ ...f, id: uuid() }));
        }}
      >
        <select className="input input--sm" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as ForwardKind })}>
          <option value="local">Local (-L)</option>
          <option value="remote">Remote (-R)</option>
          <option value="dynamic">Dynamic SOCKS (-D)</option>
        </select>
        <input className="input input--sm" value={form.bindHost} onChange={(e) => setForm({ ...form, bindHost: e.target.value })} title="Bind host" placeholder="bind host" />
        <input className="input input--sm num" type="number" min={0} max={65535} value={form.bindPort} onChange={(e) => setForm({ ...form, bindPort: Number(e.target.value) })} title="Bind port (0 = any free port)" />
        {form.kind !== "dynamic" && (
          <>
            <span className="muted">→</span>
            <input className="input input--sm" value={form.destHost ?? ""} onChange={(e) => setForm({ ...form, destHost: e.target.value })} title="Destination host" placeholder="dest host" />
            <input className="input input--sm num" type="number" min={1} max={65535} value={form.destPort ?? ""} onChange={(e) => setForm({ ...form, destPort: Number(e.target.value) })} title="Destination port" />
          </>
        )}
        <button className="btn btn--sm btn--primary" type="submit" disabled={!live || busy}>
          Start
        </button>
      </form>
      <div className="hint">
        {form.kind === "local" && "Listens on this PC and tunnels to the destination as seen from the server."}
        {form.kind === "remote" && "Listens on the server and tunnels back to the destination as seen from this PC."}
        {form.kind === "dynamic" && "Starts a local SOCKS5 proxy that routes traffic through the server."}
      </div>
      {forwardExposure(form) && <div className="form-error">⚠ {forwardExposure(form)}</div>}
    </Modal>
  );
}

export function openForwardManager(connId: string) {
  if (!getApp().connections[connId]) {
    toast.warn("No such connection");
    return;
  }
  if (getApp().connections[connId].local) {
    toast.info("Port forwarding is only available for SSH connections");
    return;
  }
  openModal((close) => <ForwardManagerBody connId={connId} close={close} />);
}
