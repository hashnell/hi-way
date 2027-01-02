import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { cls } from "../lib/util";
import { openModal } from "../state/ui";

export function Modal(props: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  className?: string;
  danger?: boolean;
  /** keys pressed anywhere in the dialog */
  onKeyDown?: (e: KeyboardEvent) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // autofocus first field (or the dialog itself)
    const el = ref.current;
    if (!el) return;
    const t = setTimeout(() => {
      const f = el.querySelector<HTMLElement>("[data-autofocus]") ?? el.querySelector<HTMLElement>("input:not([type=checkbox]):not([disabled]), select, textarea");
      (f ?? el).focus();
    }, 0);
    return () => clearTimeout(t);
  }, []);
  return (
    <div
      ref={ref}
      className={cls("modal", props.danger && "modal--danger", props.className)}
      style={{ width: props.width ?? 440 }}
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      onKeyDown={props.onKeyDown}
    >
      <div className="modal__head">
        <div className="modal__title">{props.title}</div>
        <button className="icon-btn" onClick={props.onClose} title="Close (Esc)" aria-label="Close">
          ✕
        </button>
      </div>
      <div className="modal__body">{props.children}</div>
      {props.footer && <div className="modal__foot">{props.footer}</div>}
    </div>
  );
}

export function confirmDialog(opts: {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** see ModalEntry.overLock */
  overLock?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    openModal(
      (close) => {
        const done = (v: boolean) => {
          close();
          resolve(v);
        };
        return (
          <Modal
            title={opts.title}
            onClose={() => done(false)}
            danger={opts.danger}
            footer={
              <>
                <button className="btn" onClick={() => done(false)}>
                  {opts.cancelLabel ?? "Cancel"}
                </button>
                <button className={cls("btn", opts.danger ? "btn--danger" : "btn--primary")} data-autofocus onClick={() => done(true)}>
                  {opts.confirmLabel ?? "OK"}
                </button>
              </>
            }
          >
            <div className="confirm-msg">{opts.message}</div>
          </Modal>
        );
      },
      () => resolve(false),
      { overLock: opts.overLock },
    );
  });
}

function PromptBody(props: {
  label: string;
  initial: string;
  placeholder?: string;
  password?: boolean;
  hint?: ReactNode;
  validate?: (v: string) => string | null;
  confirmLabel?: string;
  title: string;
  done: (v: string | null) => void;
}) {
  const [v, setV] = useState(props.initial);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setTimeout(() => inputRef.current?.select(), 10);
  }, []);
  const submit = () => {
    const e = props.validate?.(v) ?? null;
    if (e) return setErr(e);
    props.done(v);
  };
  return (
    <Modal
      title={props.title}
      onClose={() => props.done(null)}
      footer={
        <>
          <button className="btn" onClick={() => props.done(null)}>
            Cancel
          </button>
          <button className="btn btn--primary" onClick={submit}>
            {props.confirmLabel ?? "OK"}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span className="field__label">{props.label}</span>
          <input
            ref={inputRef}
            className="input"
            type={props.password ? "password" : "text"}
            value={v}
            placeholder={props.placeholder}
            onChange={(e) => {
              setV(e.target.value);
              setErr(null);
            }}
            spellCheck={false}
          />
        </label>
        {props.hint && <div className="hint">{props.hint}</div>}
        {err && <div className="form-error">{err}</div>}
      </form>
    </Modal>
  );
}

export function promptDialog(opts: {
  title: string;
  label: string;
  initial?: string;
  placeholder?: string;
  password?: boolean;
  hint?: ReactNode;
  validate?: (v: string) => string | null;
  confirmLabel?: string;
}): Promise<string | null> {
  return new Promise((resolve) => {
    openModal(
      (close) => (
        <PromptBody
          {...opts}
          initial={opts.initial ?? ""}
          done={(v) => {
            close();
            resolve(v);
          }}
        />
      ),
      () => resolve(null),
    );
  });
}
