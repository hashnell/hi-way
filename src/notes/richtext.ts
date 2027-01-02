// The editable text of a note: between its blocks (model.ts) and a contenteditable element.
// The browser does the typing and the formatting commands; after each change the element is read
// back into blocks. Nothing here ever handles HTML text, so there is no markup to sanitize.

import { type Block, type Run, blockText, tidyRuns } from "./model";

/** A place in the text: block index and characters into it. */
export interface Pos {
  b: number;
  o: number;
}
export interface Sel {
  from: Pos;
  to: Pos;
}

const BLOCK_TAGS: Record<string, Block["k"]> = { DIV: "p", P: "p", LI: "p", H1: "h1", H2: "h2", H3: "h2", H4: "h2", H5: "h2", H6: "h2", BLOCKQUOTE: "p", PRE: "p", UL: "p", OL: "p" };

/** Fills `root` with the blocks: one <div>, <h1> or <h2> each. */
export function renderBody(root: HTMLElement, body: Block[]) {
  root.replaceChildren(
    ...body.map((b) => {
      const el = document.createElement(b.k === "p" ? "div" : b.k);
      for (const r of b.r) {
        let node: Node = document.createTextNode(r.s);
        for (const [on, tag] of [[r.u, "u"], [r.i, "i"], [r.b, "b"]] as const) {
          if (!on) continue;
          const wrap = document.createElement(tag);
          wrap.append(node);
          node = wrap;
        }
        el.append(node);
      }
      // a line without text needs something to give it height and hold the caret
      if (!el.hasChildNodes()) el.append(document.createElement("br"));
      return el;
    }),
  );
}

/**
 * Reads the element back into blocks, with the selection as positions in them. `clean` is false
 * if the element holds anything `renderBody` would not have made (text outside a line, styled
 * spans the browser leaves when lines are joined…): then it should be rendered anew.
 */
export function readBody(root: HTMLElement): { body: Block[]; sel: Sel | null; clean: boolean } {
  const body: Block[] = [];
  let cur: Block | null = null;
  let clean = true;
  const s = window.getSelection();
  const range = s && s.rangeCount ? s.getRangeAt(0) : null;
  const inside = range && root.contains(range.startContainer) && root.contains(range.endContainer) ? range : null;
  const ends = { from: null as Pos | null, to: null as Pos | null };

  const open = (k: Block["k"]) => body.push((cur = { k, r: [] }));
  const here = (): Pos => (cur ? { b: body.length - 1, o: blockText(cur).length } : { b: body.length, o: 0 });
  /** the selection's ends that lie between the children of `node`, before child `i` */
  const markAt = (node: Node, i: number) => {
    if (inside?.startContainer === node && inside.startOffset === i) ends.from = here();
    if (inside?.endContainer === node && inside.endOffset === i) ends.to = here();
  };

  const walk = (node: Node, marks: Omit<Run, "s">, kind: Block["k"]) => {
    if (node instanceof Text) {
      if (!cur) open(kind);
      const at = here();
      if (inside?.startContainer === node) ends.from = { b: at.b, o: at.o + inside.startOffset };
      if (inside?.endContainer === node) ends.to = { b: at.b, o: at.o + inside.endOffset };
      cur!.r.push({ ...marks, s: node.data.replace(/[\u00a0\r\n]/g, " ") });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName;
    if (tag === "BR") {
      if (!cur) open(kind);
      // at the end of a line it only holds the line open; anywhere else it starts a new one
      if (node.nextSibling || node.parentElement === root) {
        clean = false;
        if (node.nextSibling) cur = null;
      }
      return;
    }
    const k = BLOCK_TAGS[tag];
    const kids = [...node.childNodes];
    if (k) {
      if (node.parentElement !== root || node.hasAttribute("style") || (tag !== "DIV" && tag !== "H1" && tag !== "H2")) clean = false;
      cur = null;
      const before = body.length;
      const inner = k === "p" ? kind : k;
      kids.forEach((c, i) => (markAt(node, i), walk(c, marks, inner)));
      if (body.length === before) open(inner);
      markAt(node, kids.length);
      cur = null;
      return;
    }
    const m = { ...marks };
    if (tag === "B" || tag === "STRONG") m.b = true;
    else if (tag === "I" || tag === "EM") m.i = true;
    else if (tag === "U") m.u = true;
    else clean = false;
    if (node.hasAttribute("style")) clean = false;
    kids.forEach((c, i) => (markAt(node, i), walk(c, m, kind)));
    markAt(node, kids.length);
  };

  const top = [...root.childNodes];
  top.forEach((c, i) => {
    markAt(root, i);
    if (!(c instanceof HTMLElement && BLOCK_TAGS[c.tagName])) clean = false;
    walk(c, {}, "p");
  });
  markAt(root, top.length);
  if (!body.length) {
    open("p");
    clean = false;
  }
  for (const b of body) b.r = tidyRuns(b.r);
  const limit = (p: Pos): Pos => {
    const b = Math.min(p.b, body.length - 1);
    return { b, o: p.b > b ? blockText(body[b]).length : Math.min(p.o, blockText(body[b]).length) };
  };
  return { body, sel: ends.from && ends.to ? { from: limit(ends.from), to: limit(ends.to) } : null, clean };
}

/** Selects a stretch of a freshly rendered element. */
export function selectIn(root: HTMLElement, sel: Sel) {
  const place = (p: Pos): [Node, number] => {
    const line = root.childNodes[Math.min(p.b, root.childNodes.length - 1)];
    if (!line) return [root, 0];
    let left = p.o;
    const texts = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let last: Text | null = null;
    while (texts.nextNode()) {
      last = texts.currentNode as Text;
      if (left <= last.length) return [last, left];
      left -= last.length;
    }
    return last ? [last, last.length] : [line, 0];
  };
  window.getSelection()?.setBaseAndExtent(...place(sel.from), ...place(sel.to));
}

/** The runs of a block from character `a` to `z`. */
function slice(b: Block, a: number, z = Infinity): Run[] {
  let at = 0;
  return b.r.flatMap((r) => {
    const s = r.s.slice(Math.max(0, a - at), Math.max(0, z - at));
    at += r.s.length;
    return s ? [{ ...r, s }] : [];
  });
}

/** Puts plain text (any number of lines) in place of the selection; it takes on the formatting there. */
export function insertText(body: Block[], sel: Sel, text: string): { body: Block[]; sel: Sel } {
  const first = body[sel.from.b];
  const last = body[sel.to.b];
  const head = slice(first, 0, sel.from.o);
  const tail = slice(last, sel.to.o);
  const { s: _, ...marks } = head[head.length - 1] ?? { s: "" };
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const added = lines.map((s, i): Block => ({
    k: i === 0 ? first.k : "p",
    r: tidyRuns([...(i === 0 ? head : []), { ...marks, s }, ...(i === lines.length - 1 ? tail : [])]),
  }));
  const end = { b: sel.from.b + lines.length - 1, o: lines[lines.length - 1].length + (lines.length === 1 ? sel.from.o : 0) };
  return { body: [...body.slice(0, sel.from.b), ...added, ...body.slice(sel.to.b + 1)], sel: { from: end, to: end } };
}

/** Takes the formatting off the selection, and headings back to normal text. */
export function clearFormat(body: Block[], sel: Sel): Block[] {
  return body.map((b, i) => {
    if (i < sel.from.b || i > sel.to.b) return b;
    const a = i === sel.from.b ? sel.from.o : 0;
    const z = i === sel.to.b ? sel.to.o : Infinity;
    return { k: "p", r: tidyRuns([...slice(b, 0, a), ...slice(b, a, z).map((r) => ({ s: r.s })), ...slice(b, z)]) };
  });
}

export const endOf = (body: Block[]): Sel => {
  const p = { b: body.length - 1, o: blockText(body[body.length - 1]).length };
  return { from: p, to: p };
};
