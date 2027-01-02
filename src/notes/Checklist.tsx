// A note's checkboxes: one text field per item, ticked ones listed below the others.

import { type KeyboardEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "../components/Icon";
import { cls } from "../lib/util";
import type { NoteDraft } from "./draft";
import { type CheckItem, newItem } from "./model";

export function Checklist({ draft }: { draft: NoteDraft }) {
  useSyncExternalStore(draft.subscribe, () => draft.tick);
  const { items } = draft.content;
  const todo = items.filter((i) => !i.done);
  const done = items.filter((i) => i.done);
  const [showDone, setShowDone] = useState(true);
  const [drag, setDrag] = useState<{ id: string; to: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const { rendered } = draft;

  // after a change that moves the keyboard: a new item, Undo…
  useLayoutEffect(() => {
    if (!draft.caret || !("item" in draft.caret)) return;
    const { item, at } = draft.caret;
    const el = root.current?.querySelector<HTMLTextAreaElement>(`[data-item="${CSS.escape(item)}"] textarea`);
    el?.focus();
    el?.setSelectionRange(at, at);
  }, [draft, rendered]);

  const set = (next: CheckItem[], caret?: { item: string; at: number }) => draft.change({ items: next }, { caret: caret ?? null });
  const replace = (id: string, ...by: CheckItem[]) => items.flatMap((i) => (i.id === id ? by : [i]));

  const add = () => {
    const it = newItem();
    const last = todo[todo.length - 1];
    set(last ? replace(last.id, last, it) : [it, ...items], { item: it.id, at: 0 });
  };

  /** Moves an open item to place `to` among the open ones. */
  const move = (id: string, to: number, at: number) => {
    const from = todo.findIndex((i) => i.id === id);
    const order = todo.filter((i) => i.id !== id);
    order.splice(to > from ? to - 1 : to, 0, todo[from]);
    if (order.every((x, i) => x.id === todo[i].id)) return;
    let n = 0;
    set(items.map((i) => (i.done ? i : order[n++])), { item: id, at });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>, it: CheckItem) => {
    const el = e.currentTarget;
    draft.caret = { item: it.id, at: el.selectionStart }; // for Undo: where the change is made
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey) return;
    const row = (it.done ? done : todo).findIndex((i) => i.id === it.id);
    const shown = [...todo, ...(showDone ? done : [])];
    const at = el.selectionStart;
    const caret = at === el.selectionEnd;
    if (e.altKey) {
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !it.done) {
        e.preventDefault();
        const to = e.key === "ArrowUp" ? row - 1 : row + 2;
        if (to >= 0 && to <= todo.length) move(it.id, to, at);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const next = newItem(it.text.slice(el.selectionEnd), it.done);
      set(replace(it.id, { ...it, text: it.text.slice(0, at) }, next), { item: next.id, at: 0 });
    } else if (e.key === "Backspace" && caret && at === 0) {
      e.preventDefault();
      const prev = (it.done ? done : todo)[row - 1];
      if (prev) {
        const joined = { ...prev, text: prev.text + it.text };
        set(items.flatMap((i) => (i.id === prev.id ? [joined] : i.id === it.id ? [] : [i])), { item: prev.id, at: prev.text.length });
      } else if (!it.text && items.length > 1) {
        const next = shown.find((i) => i.id !== it.id);
        set(replace(it.id), next && { item: next.id, at: 0 });
      }
    } else if ((e.key === "ArrowUp" && caret && at === 0) || (e.key === "ArrowDown" && caret && at === it.text.length)) {
      const other = shown[shown.findIndex((i) => i.id === it.id) + (e.key === "ArrowUp" ? -1 : 1)];
      if (!other) return;
      e.preventDefault();
      root.current?.querySelector<HTMLElement>(`[data-item="${CSS.escape(other.id)}"] textarea`)?.focus();
    }
  };

  /** Several lines at once: an item each. */
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>, it: CheckItem) => {
    const lines = e.clipboardData.getData("text/plain").split(/\r\n?|\n/).filter((l) => l.trim());
    if (lines.length < 2) return;
    e.preventDefault();
    const el = e.currentTarget;
    const end = it.text.slice(el.selectionEnd);
    const added = lines.slice(1).map((l, i) => newItem(l + (i === lines.length - 2 ? end : ""), it.done));
    const last = added[added.length - 1];
    set(replace(it.id, { ...it, text: it.text.slice(0, el.selectionStart) + lines[0] }, ...added), { item: last.id, at: last.text.length - end.length });
  };

  const startDrag = (e: React.PointerEvent<HTMLElement>, id: string) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    let to = -1;
    const onMove = (ev: PointerEvent) => {
      const rows = [...(root.current?.querySelectorAll("[data-todo]") ?? [])];
      const i = rows.findIndex((r) => {
        const b = r.getBoundingClientRect();
        return ev.clientY < b.top + b.height / 2;
      });
      to = i < 0 ? rows.length : i;
      setDrag({ id, to });
    };
    const end = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", end);
      el.removeEventListener("pointercancel", end);
      setDrag(null);
      if (ev.type === "pointerup" && to >= 0) move(id, to, 0);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
  };

  const row = (it: CheckItem, i: number) => (
    <div
      key={it.id}
      className={cls(
        "check-row",
        it.done && "check-row--done",
        drag?.id === it.id && "check-row--drag",
        drag && !it.done && drag.to === i && "check-row--before",
        drag && !it.done && drag.to === todo.length && i === todo.length - 1 && "check-row--after",
      )}
      data-item={it.id}
      data-todo={it.done ? undefined : ""}
    >
      <span className="check-row__grip" title={it.done ? undefined : "Drag to move (or Alt+↑ / Alt+↓)"} onPointerDown={(e) => !it.done && startDrag(e, it.id)}>
        {!it.done && <Icon name="grip" size={14} />}
      </span>
      <input
        type="checkbox"
        checked={it.done}
        aria-label={it.text || "Item"}
        onChange={() => set(items.map((x) => (x.id === it.id ? { ...x, done: !x.done } : x)))}
      />
      <textarea
        rows={1}
        value={it.text}
        spellCheck={false}
        aria-label="Item text"
        onFocus={(e) => (draft.caret = { item: it.id, at: e.currentTarget.selectionStart })}
        onChange={(e) =>
          draft.change(
            { items: items.map((x) => (x.id === it.id ? { ...x, text: e.target.value.replace(/[\r\n]+/g, " ") } : x)) },
            { tag: `item:${it.id}`, caret: { item: it.id, at: e.target.selectionStart }, typed: true },
          )
        }
        onKeyDown={(e) => onKeyDown(e, it)}
        onPaste={(e) => onPaste(e, it)}
      />
      <button type="button" className="icon-btn check-row__x" title="Delete item" onClick={() => set(replace(it.id))}>
        ✕
      </button>
    </div>
  );

  return (
    <div className="checklist" ref={root}>
      {todo.map(row)}
      <button type="button" className="check-add" onClick={add}>
        <Icon name="plus" size={14} /> List item
      </button>
      {done.length > 0 && (
        <>
          <button type="button" className="check-done" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
            <Icon name={showDone ? "chevronDown" : "chevronRight"} size={12} /> {done.length} ticked item{done.length === 1 ? "" : "s"}
          </button>
          {showDone && done.map(row)}
        </>
      )}
    </div>
  );
}
