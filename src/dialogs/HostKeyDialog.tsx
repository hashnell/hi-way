import { type HostKeyPrompt, sshHostkeyRespond } from "../api";
import { openModal, toast } from "../state/ui";
import { Modal } from "./Modal";

function respond(p: HostKeyPrompt, accept: boolean, remember: boolean) {
  sshHostkeyRespond(p.requestId, accept, remember).catch((e) => toast.error("Host key response failed", e));
}

export function showHostKeyPrompt(p: HostKeyPrompt) {
  let answered = false;
  openModal(
    (close) => {
      const answer = (accept: boolean, remember: boolean) => {
        answered = true;
        close();
        respond(p, accept, remember);
      };
      const changed = p.status === "changed";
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
              <button className={changed ? "btn btn--danger-outline" : "btn"} onClick={() => answer(true, false)}>
                Accept once
              </button>
              <button
                className={changed ? "btn btn--danger" : "btn btn--primary"}
                onClick={() => answer(true, true)}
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
              <p>
                Someone could be intercepting your connection (man-in-the-middle attack), or the server was
                reinstalled / its keys were rotated. Only continue if you can verify the new fingerprint through
                another channel.
              </p>
            </div>
          ) : (
            <p className="muted">
              The authenticity of this host can't be established yet. Verify the fingerprint before trusting it.
            </p>
          )}
          <dl className="kv">
            <dt>Host</dt>
            <dd>
              {p.host}:{p.port}
            </dd>
            <dt>Key type</dt>
            <dd>{p.keyType}</dd>
            <dt>Fingerprint</dt>
            <dd className="mono fingerprint">{p.fingerprint}</dd>
          </dl>
        </Modal>
      );
    },
    () => {
      if (!answered) respond(p, false, false);
    },
  );
}
