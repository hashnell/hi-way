// Drag a box over a file list to select the rows it touches, like Windows Explorer.

import { type PointerEvent as ReactPointerEvent, type RefObject, useEffect, useRef } from "react";

interface MarqueeOptions {
  /** the scrolling list; its rows carry data-path, are equally high and in the order of `rows` */
  list: RefObject<HTMLDivElement | null>;
  rows: { path: string }[];
  selected: Set<string>;
  cursor: string | null;
  anchor: string | null;
  /** `cursor` / `anchor`: the touched rows nearest the pointer / the start (none touched: null) */
  onSelect: (selected: Set<string>, cursor: string | null, anchor: string | null) => void;
}

/** Is this mouse position on the element's scrollbar (which presses count as presses on it)? */
export function onScrollbar(e: { clientX: number; clientY: number }, el: HTMLElement) {
  const r = el.getBoundingClientRect();
  return e.clientX >= r.left + el.clientLeft + el.clientWidth || e.clientY >= r.top + el.clientTop + el.clientHeight;
}

/** px from the top / bottom edge where the list starts scrolling by itself */
const EDGE = 20;

export function useMarquee(options: MarqueeOptions) {
  /** the box, an absolutely positioned child of the list. Moved directly, not through state:
   * a long list must not re-render on every pointer move. */
  const box = useRef<HTMLDivElement>(null);
  const opts = useRef(options);
  opts.current = options;
  const running = useRef<(() => void) | null>(null);
  const stop = () => running.current?.();
  useEffect(() => stop, []);

  /** Call from the list's onPointerDown. Ctrl or Shift adds to the selection. */
  const begin = (e: ReactPointerEvent) => {
    const list = opts.current.list.current;
    if (e.button !== 0 || !list || onScrollbar(e, list)) return;
    stop();

    const before = opts.current;
    const base = e.ctrlKey || e.metaKey || e.shiftKey ? before.selected : new Set<string>();
    const from = { x: e.clientX, y: e.clientY };
    let at = from;
    let active = false;
    let frame = 0;
    let done = { rows: null as unknown, lo: -1, hi: -1 };

    // positions inside the scrolled content, kept within it so the box can't make it grow
    const inList = (p: { x: number; y: number }) => {
      const r = list.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(list.clientWidth, p.x - r.left - list.clientLeft)),
        y: Math.max(0, Math.min(list.scrollHeight, p.y - r.top - list.clientTop + list.scrollTop)),
      };
    };
    const start = inList(from);

    const update = () => {
      const end = inList(at);
      const top = Math.min(start.y, end.y);
      const bottom = Math.max(start.y, end.y);
      if (box.current) {
        const left = Math.min(start.x, end.x);
        Object.assign(box.current.style, {
          display: "block",
          left: `${left}px`,
          top: `${top}px`,
          width: `${Math.max(start.x, end.x) - left}px`,
          height: `${bottom - top}px`,
        });
      }
      const { rows, onSelect } = opts.current;
      const first = list.querySelector<HTMLElement>("[data-path]");
      let lo = 0;
      let hi = -1;
      if (first) {
        lo = Math.max(0, Math.floor((top - first.offsetTop) / first.offsetHeight));
        hi = Math.min(rows.length - 1, Math.ceil((bottom - first.offsetTop) / first.offsetHeight) - 1);
      }
      if (done.rows === rows && done.lo === lo && done.hi === hi) return;
      done = { rows, lo, hi };
      const hit = rows.slice(lo, hi + 1).map((r) => r.path);
      if (end.y < start.y) hit.reverse();
      onSelect(new Set([...base, ...hit]), hit[hit.length - 1] ?? null, hit[0] ?? null);
    };

    // at the top / bottom edge the list scrolls on, faster further out, also while the pointer rests
    const tick = () => {
      frame = requestAnimationFrame(tick);
      const r = list.getBoundingClientRect();
      const over = at.y < r.top + EDGE ? at.y - r.top - EDGE : at.y > r.bottom - EDGE ? at.y - r.bottom + EDGE : 0;
      if (!over) return;
      const was = list.scrollTop;
      list.scrollTop += Math.sign(over) * Math.min(24, Math.ceil(Math.abs(over) / 4));
      if (list.scrollTop !== was) update();
    };

    const move = (ev: PointerEvent) => {
      at = { x: ev.clientX, y: ev.clientY };
      if (!active) {
        if (Math.abs(at.x - from.x) + Math.abs(at.y - from.y) < 6) return;
        active = true;
        frame = requestAnimationFrame(tick);
      }
      update();
    };
    const up = () => {
      if (active) {
        // swallow the click that follows: it would select just the row under the pointer
        const swallow = (ce: MouseEvent) => {
          ce.stopPropagation();
          ce.preventDefault();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 50);
      }
      cleanup();
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !active) return;
      ev.preventDefault();
      ev.stopPropagation();
      opts.current.onSelect(before.selected, before.cursor, before.anchor);
      cleanup();
    };
    const cleanup = () => {
      running.current = null;
      cancelAnimationFrame(frame);
      if (box.current) box.current.style.display = "none";
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cleanup, true);
      window.removeEventListener("keydown", key, true);
    };
    running.current = cleanup;
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cleanup, true);
    window.addEventListener("keydown", key, true);
  };

  return { box, begin, stop };
}
