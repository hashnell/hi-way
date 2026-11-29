// Binary split layout tree helpers (pure functions).

export type SplitDir = "row" | "col"; // row = side by side (vertical divider), col = stacked

export type LayoutNode =
  | { type: "split"; id: string; dir: SplitDir; ratio: number; a: LayoutNode; b: LayoutNode }
  | { type: "pane"; paneId: string };

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SplitRect {
  id: string;
  dir: SplitDir;
  ratio: number;
  rect: Rect;
}

export type Direction = "left" | "right" | "up" | "down";

export const leaf = (paneId: string): LayoutNode => ({ type: "pane", paneId });

export function listPanes(node: LayoutNode): string[] {
  return node.type === "pane" ? [node.paneId] : [...listPanes(node.a), ...listPanes(node.b)];
}

export function splitPane(node: LayoutNode, paneId: string, newPaneId: string, dir: SplitDir): LayoutNode {
  if (node.type === "pane") {
    if (node.paneId !== paneId) return node;
    return { type: "split", id: crypto.randomUUID(), dir, ratio: 0.5, a: node, b: leaf(newPaneId) };
  }
  return { ...node, a: splitPane(node.a, paneId, newPaneId, dir), b: splitPane(node.b, paneId, newPaneId, dir) };
}

export function removePane(node: LayoutNode, paneId: string): LayoutNode | null {
  if (node.type === "pane") return node.paneId === paneId ? null : node;
  const a = removePane(node.a, paneId);
  const b = removePane(node.b, paneId);
  if (!a) return b;
  if (!b) return a;
  if (a === node.a && b === node.b) return node;
  return { ...node, a, b };
}

export function setRatio(node: LayoutNode, splitId: string, ratio: number): LayoutNode {
  if (node.type === "pane") return node;
  if (node.id === splitId) return { ...node, ratio };
  return { ...node, a: setRatio(node.a, splitId, ratio), b: setRatio(node.b, splitId, ratio) };
}

export function swapPanes(node: LayoutNode, p1: string, p2: string): LayoutNode {
  if (node.type === "pane") {
    if (node.paneId === p1) return leaf(p2);
    if (node.paneId === p2) return leaf(p1);
    return node;
  }
  return { ...node, a: swapPanes(node.a, p1, p2), b: swapPanes(node.b, p1, p2) };
}

/** Computes fractional rectangles (0..1) for every pane and split. */
export function computeRects(
  node: LayoutNode,
  rect: Rect = { x: 0, y: 0, w: 1, h: 1 },
  out: { panes: Record<string, Rect>; splits: SplitRect[] } = { panes: {}, splits: [] },
) {
  if (node.type === "pane") {
    out.panes[node.paneId] = rect;
    return out;
  }
  out.splits.push({ id: node.id, dir: node.dir, ratio: node.ratio, rect });
  if (node.dir === "row") {
    const wa = rect.w * node.ratio;
    computeRects(node.a, { x: rect.x, y: rect.y, w: wa, h: rect.h }, out);
    computeRects(node.b, { x: rect.x + wa, y: rect.y, w: rect.w - wa, h: rect.h }, out);
  } else {
    const ha = rect.h * node.ratio;
    computeRects(node.a, { x: rect.x, y: rect.y, w: rect.w, h: ha }, out);
    computeRects(node.b, { x: rect.x, y: rect.y + ha, w: rect.w, h: rect.h - ha }, out);
  }
  return out;
}

const EPS = 1e-6;

/** Finds the nearest pane in a direction (tmux select-pane -L/-R/-U/-D). */
export function neighbor(node: LayoutNode, paneId: string, dir: Direction): string | null {
  const { panes } = computeRects(node);
  const r = panes[paneId];
  if (!r) return null;
  let best: string | null = null;
  let bestScore = Infinity;
  for (const [id, o] of Object.entries(panes)) {
    if (id === paneId) continue;
    let adjacent = false;
    let overlap = 0;
    let dist = 0;
    if (dir === "left" || dir === "right") {
      adjacent = dir === "left" ? Math.abs(o.x + o.w - r.x) < EPS : Math.abs(r.x + r.w - o.x) < EPS;
      overlap = Math.min(r.y + r.h, o.y + o.h) - Math.max(r.y, o.y);
      dist = Math.abs(o.y + o.h / 2 - (r.y + r.h / 2));
    } else {
      adjacent = dir === "up" ? Math.abs(o.y + o.h - r.y) < EPS : Math.abs(r.y + r.h - o.y) < EPS;
      overlap = Math.min(r.x + r.w, o.x + o.w) - Math.max(r.x, o.x);
      dist = Math.abs(o.x + o.w / 2 - (r.x + r.w / 2));
    }
    if (adjacent && overlap > EPS && dist < bestScore) {
      bestScore = dist;
      best = id;
    }
  }
  return best;
}
