// Tiny pointer-event based drag & drop.
// HTML5 drag & drop is unreliable inside Tauri on Windows while the window's native file-drop
// handler is enabled, so all in-app dragging (sessions, tabs, file rows) goes through this.
import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";
import { create } from "zustand";
import { uuid } from "./util";

export interface DragPayload {
  type: "session" | "folder" | "tab" | "files";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  label: string;
}

export interface DropTarget {
  accept: (p: DragPayload) => boolean;
  onDrop: (p: DragPayload, e: PointerEvent, el: HTMLElement) => void;
}

const targets = new Map<string, { current: DropTarget }>();

interface DndState {
  drag: DragPayload | null;
  x: number;
  y: number;
  overId: string | null;
}

export const useDnd = create<DndState>(() => ({ drag: null, x: 0, y: 0, overId: null }));

function findTarget(x: number, y: number, p: DragPayload): { id: string; el: HTMLElement } | null {
  let el = document.elementFromPoint(x, y) as HTMLElement | null;
  while (el) {
    const id = el.dataset?.drop;
    if (id) {
      const t = targets.get(id);
      if (t && t.current.accept(p)) return { id, el };
    }
    el = el.parentElement;
  }
  return null;
}

/** Call from onPointerDown of a draggable element. */
export function beginDrag(e: ReactPointerEvent, payload: DragPayload | (() => DragPayload | null)) {
  if (e.button !== 0) return;
  const sx = e.clientX;
  const sy = e.clientY;
  let p: DragPayload | null = null;
  let active = false;

  const move = (ev: PointerEvent) => {
    if (!active) {
      if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 6) return;
      p = typeof payload === "function" ? payload() : payload;
      if (!p) return cleanup();
      active = true;
      document.body.classList.add("dragging");
    }
    const t = findTarget(ev.clientX, ev.clientY, p!);
    useDnd.setState({ drag: p, x: ev.clientX, y: ev.clientY, overId: t?.id ?? null });
  };
  const up = (ev: PointerEvent) => {
    if (active && p) {
      const t = findTarget(ev.clientX, ev.clientY, p);
      // swallow the click that follows a drag
      const swallow = (ce: MouseEvent) => {
        ce.stopPropagation();
        ce.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 50);
      if (t) {
        try {
          targets.get(t.id)?.current.onDrop(p, ev, t.el);
        } catch (err) {
          console.error(err);
        }
      }
    }
    cleanup();
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") cleanup();
  };
  const cleanup = () => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("keydown", key, true);
    document.body.classList.remove("dragging");
    useDnd.setState({ drag: null, overId: null });
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("keydown", key, true);
}

/** Registers a drop target; spread the returned props on the element. */
export function useDropTarget(target: DropTarget) {
  const idRef = useRef<string>("");
  if (!idRef.current) idRef.current = uuid();
  const ref = useRef(target);
  ref.current = target;
  useEffect(() => {
    const id = idRef.current;
    targets.set(id, ref);
    return () => {
      targets.delete(id);
    };
  }, []);
  const isOver = useDnd((s) => s.overId === idRef.current);
  return { dropProps: { "data-drop": idRef.current }, isOver };
}
