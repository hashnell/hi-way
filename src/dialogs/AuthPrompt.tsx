import { useState } from "react";
import { openModal } from "../state/ui";
import { Modal } from "./Modal";

export interface AuthPromptResult {
  secret: string;
  save: boolean;
}

function AuthBody(props: {
  kind: "password" | "passphrase";
  target: string;
  message: string;
  retry: boolean;
  canSave: boolean;
  /** checkbox text; defaults to "Save <kind> in the session store" */
  saveLabel?: string;
  done: (r: AuthPromptResult | null) => void;
}) {
  const [secret, setSecret] = useState("");
  const [save, setSave] = useState(false);
  const [show, setShow] = useState(false);
  const label = props.kind === "password" ? "Password" : "Key passphrase";
  return (
    <Modal
      title={props.kind === "password" ? "Password required" : "Key passphrase required"}
      onClose={() => props.done(null)}
      width={400}
      footer={
        <>
          <button className="btn" onClick={() => props.done(null)}>
            Cancel
          </button>
          <button className="btn btn--primary" onClick={() => props.done({ secret, save })}>
            Connect
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          props.done({ secret, save });
        }}
      >
        <div className="auth-target">
          <span className="muted">Connecting to</span> <strong>{props.target}</strong>
        </div>
        {props.message && <div className={props.retry ? "form-error" : "hint"}>{props.message}</div>}
        <label className="field">
          <span className="field__label">{label}</span>
          <div className="input-row">
            <input
              className="input"
              type={show ? "text" : "password"}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              data-autofocus
              autoComplete="off"
            />
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setShow(!show)}>
              {show ? "Hide" : "Show"}
            </button>
          </div>
        </label>
        {props.canSave && (
          <label className="check">
            <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
            {props.saveLabel ?? `Save ${props.kind} in the session store`}
          </label>
        )}
      </form>
    </Modal>
  );
}

export function authPrompt(opts: {
  kind: "password" | "passphrase";
  target: string;
  message: string;
  retry: boolean;
  canSave: boolean;
  saveLabel?: string;
}): Promise<AuthPromptResult | null> {
  return new Promise((resolve) => {
    openModal(
      (close) => (
        <AuthBody
          {...opts}
          done={(r) => {
            close();
            resolve(r);
          }}
        />
      ),
      () => resolve(null),
    );
  });
}
