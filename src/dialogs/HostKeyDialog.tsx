import { useEffect, useState } from "react";
import { type HostKeyPrompt, sshHostkeyRespond } from "../api";
import { openModal, toast } from "../state/ui";
import { useVault } from "../state/vault";
import { Modal } from "./Modal";

/**
 * The prompt appears whenever the server answers — often while the user is still typing, or on
 * the second click of a double-click that started the connection. Like browser security
 * prompts, the accept buttons only work once there has been no key press for this long, so a
 * stray Enter / click can't trust a key nobody has looked at.
 */
const ARM_DELAY_MS = 1000;

function respond(p: HostKeyPrompt, accept: boolean, remember: boolean) {
  sshHostkeyRespond(p.requestId, accept, remember).catch((e) => toast.error("Host key response failed", e));
}

function useArmed(): boolean {
  const [armed, setArmed] = useState(false);
  // hidden behind the lock screen nobody is looking at it: the wait starts when it is shown
  const hidden = useVault((s) => s.state !== "unlocked");
  useEffect(() => {
    if (hidden) return setArmed(false);
    if (armed) return;
    let timer = window.setTimeout(() => setArmed(true), ARM_DELAY_MS);
    const restart = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setArmed(true), ARM_DELAY_MS);
    };
    window.addEventListener("keydown", restart, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", restart, true);
    };
  }, [armed, hidden]);
  return armed && !hidden;
}

function HostKeyBody({ p, answer }: { p: HostKeyPrompt; answer: (accept: boolean, remember: boolean) => void }) {
  const armed = useArmed();
  const accept = (remember: boolean) => {
    if (armed) answer(true, remember);
  };
  const changed = p.status === "changed";
  const known = p.knownKeyTypes ?? [];
  // a key of another type than the one on record: classic MITM downgrade — say so explicitly
  const typeSwitch = changed && known.length > 0 && !known.includes(p.keyType);
  return (
    <Modal
      title={changed ? "⚠ HOST KEY HAS CHANGED" : "Unknown host key"}
      onClose={() => answer(false, false)}
      danger={changed}
      width={520}
      footer={
        <>
          <button className="btn" onClick={() => answer(false, false)} data-autofocus={changed ? true : undefined}>
            Reject
          </button>
          <button className={changed ? "btn btn--danger-outline" : "btn"} aria-disabled={!armed} onClick={() => accept(false)}>
            Accept once
          </button>
          <button
            className={changed ? "btn btn--danger" : "btn btn--primary"}
            aria-disabled={!armed}
            onClick={() => accept(true)}
            data-autofocus={changed ? undefined : true}
          >
            {changed ? "Replace & remember" : "Accept & remember"}
          </button>
        </>
      }
    >
      {changed ? (
        <div className="hostkey-warning">
          <strong>The host key for this server does not match the one you saved.</strong>
          {typeSwitch && (
            <p>
              The server presented a <code>{p.keyType}</code> key, but you trusted it by its <code>{known.join(", ")}</code>{" "}
              key — which it did not use. A legitimate server normally keeps proving itself with the key you already know.
            </p>
          )}
          <p>
            Someone could be intercepting your connection (man-in-the-middle attack), or the server was reinstalled / its
            keys were rotated. Only continue if you can verify the new fingerprint through another channel.
          </p>
        </div>
      ) : (
        <p className="muted">The authenticity of this host can't be established yet. Verify the fingerprint before trusting it.</p>
      )}
      <dl className="kv">
        <dt>Host</dt>
        <dd>
          {p.host}:{p.port}
        </dd>
        <dt>Key type</dt>
        <dd>{p.keyType}</dd>
        {changed && known.length > 0 && (
          <>
            <dt>On record</dt>
            <dd>{known.join(", ")}</dd>
          </>
        )}
        <dt>Fingerprint</dt>
        <dd className="mono fingerprint">{p.fingerprint}</dd>
      </dl>
    </Modal>
  );
}

export function showHostKeyPrompt(p: HostKeyPrompt) {
  let answered = false;
  openModal(
    (close) => (
      <HostKeyBody
        p={p}
        answer={(accept, remember) => {
          answered = true;
          close();
          respond(p, accept, remember);
        }}
      />
    ),
    () => {
      if (!answered) respond(p, false, false);
    },
  );
}
