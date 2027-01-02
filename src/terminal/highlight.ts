// Colours words like `error`, `warning` and `ok` in terminal output (Settings → Coloured words).
//
// The colours are xterm decorations on top of the text: what the program sent is not touched, so
// copy, search and colours of its own stay as they are. Only the rows on screen are looked at.

import type { IBufferLine, IDecoration, IMarker, Terminal } from "@xterm/xterm";

export interface WordLists {
  red: string;
  yellow: string;
  green: string;
}

type Colour = keyof WordLists;

/** What to look for; null if there is nothing. */
export type Words = { regex: RegExp; colourOf: Map<string, Colour> } | null;

const MAX_WORDS = 200;
/** how far a line that wraps is followed above and below the screen */
const MAX_WRAP = 30;
/** output can arrive faster than it is worth being looked at */
const EVERY = 60;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The words of a list as typed in Settings: separated by commas or line breaks. */
export function splitWords(list: string): string[] {
  const words = list.split(/[,\n]/).map((w) => w.trim().replace(/\s+/g, " ").toLowerCase());
  return [...new Set(words.filter((w) => w && w.length <= 60))].slice(0, MAX_WORDS);
}

/**
 * Whole words, in any case. Not coloured is what says that there is none of it: "0 errors",
 * "no warnings", "failed=0".
 */
export function compileWords(lists: WordLists): Words {
  const colourOf = new Map<string, Colour>();
  for (const colour of ["red", "yellow", "green"] as const)
    for (const w of splitWords(lists[colour])) if (!colourOf.has(w)) colourOf.set(w, colour);
  if (!colourOf.size) return null;
  const any = [...colourOf.keys()].sort((a, b) => b.length - a.length).map((w) => escape(w).replace(/ /g, " {1,3}"));
  const before = String.raw`(?<![\p{L}\p{N}_])(?<!(?<![\p{L}\p{N}_.])(?:0|no|without|zero) {1,3})`;
  const after = String.raw`(?![\p{L}\p{N}_])(?! {0,3}[=:] {0,3}0(?![\p{L}\p{N}]|\.\p{N}))`;
  return { regex: new RegExp(`${before}(?:${any.join("|")})${after}`, "giu"), colourOf };
}

export interface Hit {
  start: number;
  end: number;
  colour: Colour;
}

export function findWords(text: string, words: NonNullable<Words>): Hit[] {
  const hits: Hit[] = [];
  for (const m of text.matchAll(words.regex)) {
    const colour = words.colourOf.get(m[0].toLowerCase().replace(/ +/g, " "));
    if (colour) hits.push({ start: m.index, end: m.index + m[0].length, colour });
  }
  return hits;
}

/** The column of each character of a row's text: wide characters take two, combining ones none. */
function columnsOf(line: IBufferLine, cols: number): number[] {
  const at: number[] = [];
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    for (let i = 0; i < (cell.getChars().length || 1); i++) at.push(x);
  }
  at.push(cols);
  return at;
}

/** Whether the program left these cells in the plain colours. */
function isPlain(line: IBufferLine, from: number, to: number): boolean {
  for (let x = from; x < to; x++) {
    const c = line.getCell(x);
    if (!c || !c.isFgDefault() || !c.isBgDefault() || c.isInverse() || c.isInvisible()) return false;
  }
  return true;
}

interface Mark {
  marker: IMarker;
  decoration: IDecoration;
  x: number;
  width: number;
  color: string;
}

export class Highlighter {
  private marks: Mark[] = [];
  private timer: number | undefined;
  private words: Words = null;
  private disposables: { dispose(): void }[];

  constructor(private term: Terminal) {
    this.disposables = [
      term.onRender(() => this.soon()),
      // xterm would draw them over whatever is on the same row of the other screen (vim, less…)
      term.buffer.onBufferChange(() => this.clear()),
    ];
  }

  set(words: Words) {
    if (words === this.words) return;
    this.words = words;
    this.clear();
    this.soon();
  }

  dispose() {
    clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
    this.clear();
  }

  private clear() {
    for (const m of this.marks) m.marker.dispose(); // takes its decorations with it
    this.marks = [];
  }

  private soon() {
    if (!this.words && !this.marks.length) return;
    this.timer ??= window.setTimeout(() => {
      this.timer = undefined;
      this.update();
    }, EVERY);
  }

  /** What should be coloured on the rows now on screen, by `line:x:width:color`. */
  private wanted(): Map<string, { line: number; x: number; width: number; color: string }> {
    const { term, words } = this;
    const out = new Map<string, { line: number; x: number; width: number; color: string }>();
    const buf = term.buffer.active;
    if (!words || buf.type !== "normal") return out;
    const top = buf.viewportY;
    const bottom = Math.min(buf.length, top + term.rows);
    let y = top;
    // a line that wraps is read as one, also where it goes on off the screen
    while (y > 0 && top - y < MAX_WRAP && buf.getLine(y)?.isWrapped) y--;
    while (y < bottom) {
      const rows: { line: IBufferLine; y: number; start: number; text: string }[] = [];
      let text = "";
      for (let n = 0; ; n++) {
        const line = buf.getLine(y + n);
        if (!line || (n > 0 && !line.isWrapped) || n > MAX_WRAP + term.rows) break;
        const t = line.translateToString(false, 0, term.cols);
        rows.push({ line, y: y + n, start: text.length, text: t });
        text += t;
      }
      if (!rows.length) break;
      for (const hit of findWords(text, words)) {
        const color = term.options.theme?.[hit.colour];
        if (!color || !/^#[0-9a-f]{6}$/i.test(color)) continue;
        const parts = rows
          .filter((r) => r.start < hit.end && r.start + r.text.length > hit.start)
          .map((r) => {
            // eslint-disable-next-line no-control-regex
            const at = /^[\x00-\x7f]*$/.test(r.text) ? null : columnsOf(r.line, term.cols);
            const from = Math.max(0, hit.start - r.start);
            const to = Math.min(r.text.length, hit.end - r.start);
            return { r, x: at ? at[from] : from, end: at ? at[to] : to };
          });
        if (!parts.every((p) => isPlain(p.r.line, p.x, p.end))) continue;
        for (const { r, x, end } of parts)
          if (r.y >= top && r.y < bottom) out.set(`${r.y}:${x}:${end - x}:${color}`, { line: r.y, x, width: end - x, color });
      }
      y += rows.length;
    }
    return out;
  }

  /** Changes only what differs: every new decoration makes xterm draw again, and so calls this again. */
  private update() {
    const wanted = this.wanted();
    const keep: Mark[] = [];
    const stale: Mark[] = [];
    for (const m of this.marks) {
      if (m.marker.isDisposed) continue; // its line left the scrollback
      (wanted.delete(`${m.marker.line}:${m.x}:${m.width}:${m.color}`) ? keep : stale).push(m);
    }
    for (const m of stale) m.marker.dispose();
    this.marks = keep;
    const buf = this.term.buffer.active;
    for (const { line, x, width, color } of wanted.values()) {
      const marker = this.term.registerMarker(line - buf.baseY - buf.cursorY);
      const decoration = this.term.registerDecoration({ marker, x, width, foregroundColor: color });
      if (decoration) this.marks.push({ marker, decoration, x, width, color });
      else marker.dispose();
    }
  }
}
