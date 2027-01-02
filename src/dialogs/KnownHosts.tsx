import { useEffect, useMemo, useState } from "react";
import { type KnownHostEntry, knownHostsList, knownHostsRemove } from "../api";
import { Icon } from "../components/Icon";
import { copyText, errMsg } from "../lib/util";
import { openModal, toast } from "../state/ui";
import { confirmDialog, Modal } from "./Modal";

/** What to call an entry. A hashed name can only be told if a saved session matches it. */
const nameOf = (e: KnownHostEntry) => (e.hashed ? "Name not readable (hashed)" : e.hosts.join(", "));
const KIND = { "@revoked": "REVOKED", "@cert-authority": "CA" } as const;

function KnownHostsBody({ close }: { close: () => void }) {
  const [list, setList] = useState<KnownHostEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");

  const load = () =>
    knownHostsList().then(
      (l) => (setList(l), setError(null)),
      (e) => (setList([]), setError(errMsg(e))),
    );
  useEffect(() => void load(), []);

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (list ?? []).filter((e) => {
      const text = [nameOf(e), ...e.sessions, e.keyType, e.fingerprint].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [list, q]);

  const remove = async (entries: KnownHostEntry[]) => {
    const revoked = entries.some((e) => e.marker === "@revoked");
    const ok = await confirmDialog({
      title: entries.length === 1 ? "Remove this host key?" : `Remove ${entries.length} host keys?`,
      message: (
        <>
          <p>
            {entries.length === 1 ? (
              <>
                <code>{nameOf(entries[0])}</code>
                {entries[0].sessions.length > 0 && ` (${entries[0].sessions.join(", ")})`}
              </>
            ) : (
              "The entries shown in the list"
            )}{" "}
            will be removed from <code>known_hosts</code>, which other SSH programs on this PC use too. At the next connection you are asked to
            check and accept the server's key again.
          </p>
          {revoked && <p>A REVOKED entry blocks a key that must not be trusted. Without it, that key can be accepted again.</p>}
        </>
      ),
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    try {
      const n = await knownHostsRemove(entries.map((e) => e.id));
      if (n) toast.success(entries.length === 1 ? "Host key removed" : `${entries.length} host keys removed`);
      else toast.info("Nothing was removed", "The file has changed meanwhile; the list is up to date now.");
    } catch (e) {
      toast.error("Could not remove it", e);
    }
    await load();
  };

  return (
    <Modal
      title="Known hosts"
      onClose={close}
      width={760}
      footer={
        <>
          {q.trim() && shown.length > 1 && (
            <button className="btn btn--ghost" onClick={() => void remove(shown)}>
              Remove the {shown.length} shown…
            </button>
          )}
          <button className="btn btn--primary" onClick={close}>
            Done
          </button>
        </>
      }
    >
      <div className="hint">
        The servers whose key you accepted, from <code>.ssh\known_hosts</code>. Remove an entry when a server was set up anew and its key changed for
        a good reason.
      </div>
      <input className="input" placeholder="Filter by host, session or fingerprint" value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} data-autofocus />
      {error && <div className="form-error">{error}</div>}
      <div className="kh-list">
        {!list && <div className="muted kh-empty">Loading…</div>}
        {list && !error && !shown.length && <div className="muted kh-empty">{list.length ? "No entry matches the filter." : "No host keys are saved yet."}</div>}
        {shown.map((e) => (
          <div className="kh-row" key={e.id}>
            <div className="kh-main">
              <div className="kh-name">
                <span className={e.hashed ? "muted" : undefined}>{nameOf(e)}</span>
                {e.marker && <span className="badge">{KIND[e.marker]}</span>}
                {e.sessions.map((s) => (
                  <span key={s} className="badge" title="Saved session">
                    {s}
                  </span>
                ))}
              </div>
              <div className="kh-key mono" title="Key type and fingerprint">
                {e.keyType ? `${e.keyType}  ${e.fingerprint}` : "not a key Hi-Way can read"}
              </div>
            </div>
            {e.fingerprint && (
              <button
                className="icon-btn"
                title="Copy the fingerprint"
                onClick={() => void copyText(e.fingerprint!).then((ok) => (ok ? toast.success("Fingerprint copied") : toast.error("Clipboard is not available")))}
              >
                <Icon name="copy" size={14} />
              </button>
            )}
            <button className="icon-btn" title="Remove…" onClick={() => void remove([e])}>
              <Icon name="trash" size={14} />
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export function openKnownHosts() {
  openModal((close) => <KnownHostsBody close={close} />);
}
