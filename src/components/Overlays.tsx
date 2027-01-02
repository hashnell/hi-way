import { useLayoutEffect, useRef, useState } from "react";
import { useDnd } from "../lib/dnd";
import { cls } from "../lib/util";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";

export function ModalHost() {
  const modals = useUi((s) => s.modals);
  const closeModal = useUi((s) => s.closeModal);
  // Dialogs stay as they are behind the lock screen, with what was typed in them; ones that come
  // up meanwhile (a host key question…) wait there too.
  const locked = useVault((s) => s.state !== "unlocked");
  // the dialog next to which the mouse went down: selecting text in it may well end outside
  const pressed = useRef<string | null>(null);
  return (
    <>
      {modals.map((m, i) => (
        <div
          key={m.id}
          className={cls("modal-backdrop", i < modals.length - 1 && "modal-backdrop--under")}
          style={{ display: locked && !m.overLock ? "none" : undefined }}
          onMouseDown={(e) => {
            pressed.current = e.target === e.currentTarget ? m.id : null;
          }}
          onClick={(e) => {
            if (!m.clickAway || e.target !== e.currentTarget || pressed.current !== m.id) return;
            m.onDismiss?.();
            closeModal(m.id);
          }}
        >
          {m.render(() => closeModal(m.id))}
        </div>
      ))}
    </>
  );
}

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  const dismiss = useUi((s) => s.dismissToast);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={cls("toast", `toast--${t.kind}`)} {...(t.kind === "progress" && t.actions ? {} : { onClick: () => dismiss(t.id), title: "Click to dismiss" })}>
          {t.kind === "progress" && <span className="spinner" />}
          <div className="toast__body">
            <div className="toast__text">{t.text}</div>
            {t.detail && <div className="toast__detail">{t.detail}</div>}
            {t.actions && (
              <div className="toast__actions">
                {t.actions.map((a) => (
                  // the click goes on to the toast, which closes (not one that shows work going on)
                  <button key={a.label} className="btn btn--sm" onClick={a.onClick}>
                    {a.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

export function ContextMenu() {
  const menu = useUi((s) => s.menu);
  const hide = useUi((s) => s.hideMenu);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [active, setActive] = useState(-1);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const x = Math.min(menu.x, window.innerWidth - r.width - 4);
    const y = Math.min(menu.y, window.innerHeight - r.height - 4);
    setPos({ x: Math.max(4, x), y: Math.max(4, y) });
    setActive(-1);
    ref.current.focus();
  }, [menu]);

  if (!menu) return null;
  const items = menu.items;
  const selectable = items.map((it, i) => (!it.separator && !it.header && !it.disabled ? i : -1)).filter((i) => i >= 0);

  return (
    <div
      className="ctx-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) hide();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        hide();
      }}
    >
      <div
        ref={ref}
        className="ctx-menu"
        style={{ left: pos.x, top: pos.y }}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const cur = selectable.indexOf(active);
            const next = e.key === "ArrowDown" ? cur + 1 : cur - 1;
            setActive(selectable[(next + selectable.length) % selectable.length] ?? -1);
          } else if (e.key === "Enter" && active >= 0) {
            e.preventDefault();
            hide();
            items[active].onClick?.();
          } else if (e.key === "Escape") {
            hide();
          }
        }}
      >
        {items.map((it, i) =>
          it.separator ? (
            <div key={i} className="ctx-sep" />
          ) : it.header ? (
            <div key={i} className="ctx-header">
              {it.label}
            </div>
          ) : (
            <button
              key={i}
              className={cls("ctx-item", it.danger && "ctx-item--danger", i === active && "ctx-item--active")}
              disabled={it.disabled}
              onMouseEnter={() => setActive(i)}
              onClick={() => {
                hide();
                it.onClick?.();
              }}
            >
              <span className="ctx-check">{it.checked ? "✓" : ""}</span>
              <span className="ctx-label">{it.label}</span>
              {it.shortcut && <span className="ctx-shortcut">{it.shortcut}</span>}
            </button>
          ),
        )}
      </div>
    </div>
  );
}

export function DragGhost() {
  const drag = useDnd((s) => s.drag);
  const x = useDnd((s) => s.x);
  const y = useDnd((s) => s.y);
  const over = useDnd((s) => s.overId);
  if (!drag) return null;
  return (
    <div className={cls("drag-ghost", !over && "drag-ghost--nodrop")} style={{ left: x + 12, top: y + 10 }}>
      {drag.label}
    </div>
  );
}
