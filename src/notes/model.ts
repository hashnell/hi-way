// What a note is, and the plain-data side of it: reading stored notes back safely, text ↔ checkbox
// items, search. Formatted text is kept as blocks of runs, never as HTML: a note from a backup file
// can hold any text, but no markup.

import { uuid } from "../lib/util";

/** A piece of text with its formatting. */
export interface Run {
  s: string;
  b?: boolean;
  i?: boolean;
  u?: boolean;
}

/** A line of text: normal or a heading. */
export interface Block {
  k: "p" | "h1" | "h2";
  r: Run[];
}

export interface CheckItem {
  id: string;
  text: string;
  done: boolean;
}

export interface NoteImage {
  /** see note_image_get */
  id: string;
  w: number;
  h: number;
  /** made with "Add drawing": opens for drawing, not for viewing */
  drawing?: boolean;
}

/** The part of a note that Undo and the version history cover. */
export interface NoteContent {
  title: string;
  mode: "text" | "list";
  /** mode "text" */
  body: Block[];
  /** mode "list" */
  items: CheckItem[];
  images: NoteImage[];
}

export type Repeat = "none" | "daily" | "weekly" | "monthly" | "yearly";

export interface Reminder {
  /** ms */
  at: number;
  repeat: Repeat;
  /** the first time it was set for: what a repeat counts from (the 31st stays the 31st) */
  start?: number;
  /** it has come up (one that repeats moves on to its next time instead) */
  done?: boolean;
}

export interface NoteVersion extends NoteContent {
  /** ms: when the note was last like this */
  at: number;
}

/**
 * A locked note takes the master password to change or delete ("shown") and also to see more of it
 * than the title ("hidden"). The backend sees to that, see notes.rs.
 */
export type NoteLock = "shown" | "hidden";

/** Everything else about a note: changed straight away, outside Undo. */
export interface NoteMeta {
  /** key into NOTE_COLORS, "" = none */
  color: string;
  labels: string[];
  pinned: boolean;
  reminder: Reminder | null;
  lock: NoteLock | null;
}

export interface Note extends NoteContent, NoteMeta {
  id: string;
  created: number;
  updated: number;
  /** earlier contents, newest first */
  versions: NoteVersion[];
  /** the content is hidden, and not here: title only. Tells the backend that it was not deleted. */
  withheld?: true;
}

/** The colours themselves are in notes.css (--note-…), one set for the dark and one for the light UI. */
export const NOTE_COLORS: { key: string; name: string }[] = [
  { key: "", name: "No colour" },
  { key: "coral", name: "Coral" },
  { key: "peach", name: "Peach" },
  { key: "sand", name: "Sand" },
  { key: "mint", name: "Mint" },
  { key: "sage", name: "Sage" },
  { key: "fog", name: "Fog" },
  { key: "storm", name: "Storm" },
  { key: "dusk", name: "Dusk" },
  { key: "blossom", name: "Blossom" },
  { key: "clay", name: "Clay" },
  { key: "chalk", name: "Chalk" },
];

export const noteColorVar = (key: string) => (key ? `var(--note-${key})` : undefined);

export const MAX_LABEL = 50;

// ── text ──

export const emptyBody = (): Block[] => [{ k: "p", r: [] }];

export const emptyContent = (): NoteContent => ({ title: "", mode: "text", body: emptyBody(), items: [], images: [] });

export const blockText = (b: Block) => b.r.map((r) => r.s).join("");
export const bodyText = (body: Block[]) => body.map(blockText).join("\n");

export const textToBody = (text: string): Block[] =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((s) => ({ k: "p", r: s ? [{ s }] : [] }));

/** Joins neighbouring runs with the same formatting and drops empty ones. */
export function tidyRuns(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const r of runs) {
    if (!r.s) continue;
    const last = out[out.length - 1];
    if (last && !last.b === !r.b && !last.i === !r.i && !last.u === !r.u) last.s += r.s;
    else out.push({ s: r.s, ...(r.b && { b: true }), ...(r.i && { i: true }), ...(r.u && { u: true }) });
  }
  return out;
}

export const newItem = (text = "", done = false): CheckItem => ({ id: uuid(), text, done });

/** "Show checkboxes": every line with text becomes an item. */
export const bodyToItems = (body: Block[]): CheckItem[] => {
  const lines = body.map(blockText).filter((s) => s.trim());
  return lines.length ? lines.map((s) => newItem(s)) : [newItem()];
};

/** "Hide checkboxes": every item becomes a line. */
export const itemsToBody = (items: CheckItem[]): Block[] => {
  const kept = items.filter((i) => i.text.trim());
  return kept.length ? kept.map((i) => ({ k: "p", r: [{ s: i.text }] })) : emptyBody();
};

export const isEmpty = (n: NoteContent) =>
  !n.title.trim() && !n.images.length && !(n.mode === "list" ? n.items.some((i) => i.text.trim()) : bodyText(n.body).trim());

export const contentOf = (n: NoteContent): NoteContent => ({ title: n.title, mode: n.mode, body: n.body, items: n.items, images: n.images });

export const sameContent = (a: NoteContent, b: NoteContent) => JSON.stringify(contentOf(a)) === JSON.stringify(contentOf(b));

/** The note as plain text, for "Copy text". */
export function noteText(n: NoteContent): string {
  const body = n.mode === "list" ? n.items.map((i) => `[${i.done ? "x" : " "}] ${i.text}`).join("\n") : bodyText(n.body);
  return [n.title.trim(), body].filter((s) => s.trim()).join("\n");
}

/** A note without what its lock hides. */
export const withoutHidden = (n: Note): Note =>
  n.lock === "hidden" ? { ...n, ...emptyContent(), title: n.title, versions: [], withheld: true } : n;

/** A name for a note, for messages about it. */
export function noteName(n: NoteContent & { lock?: NoteLock | null }): string {
  const hidden = n.lock === "hidden";
  const text = hidden ? [] : n.mode === "list" ? n.items.map((i) => i.text) : n.body.map(blockText);
  const first = [n.title, ...text].find((s) => s.trim())?.trim();
  if (!first) return hidden ? "Locked note" : n.images.length ? "Image note" : "Empty note";
  return first.length > 60 ? `${first.slice(0, 57)}…` : first;
}

export function matchesNote(n: Note, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || [n.title, ...n.labels, n.mode === "list" ? n.items.map((i) => i.text).join("\n") : bodyText(n.body)].some((s) => s.toLowerCase().includes(q));
}

// ── earlier versions ──

const MAX_VERSIONS = 30;
/** They are part of the vault, which is written as a whole: a note that is a long text gets fewer. */
const MAX_VERSION_CHARS = 200_000;

export function addVersion(versions: NoteVersion[], v: NoteVersion): NoteVersion[] {
  if (isEmpty(v) || (versions[0] && sameContent(versions[0], v))) return versions;
  let chars = 0;
  // the newest one always stays, whatever its size
  return [v, ...versions].slice(0, MAX_VERSIONS).filter((x, i) => (chars += JSON.stringify(x).length) <= MAX_VERSION_CHARS || i === 0);
}

// ── stored notes ──

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const objects = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown, otherwise: number) => (typeof v === "number" && Number.isFinite(v) ? v : otherwise);
const REPEATS: readonly unknown[] = ["none", "daily", "weekly", "monthly", "yearly"];
/** what Date can show */
const MAX_TIME = 8.64e15;

function cleanContent(o: Raw): NoteContent {
  const body = objects(o.body).map((b): Block => ({
    k: b.k === "h1" || b.k === "h2" ? b.k : "p",
    r: tidyRuns(objects(b.r).map((r) => ({ s: str(r.s).replace(/[\r\n]+/g, " "), b: !!r.b, i: !!r.i, u: !!r.u }))),
  }));
  return {
    title: str(o.title),
    mode: o.mode === "list" ? "list" : "text",
    body: body.length ? body : emptyBody(),
    items: objects(o.items).map((i) => ({ id: str(i.id) || uuid(), text: str(i.text), done: !!i.done })),
    images: objects(o.images)
      .filter((i) => str(i.id))
      .map((i) => ({ id: str(i.id), w: Math.max(1, num(i.w, 1)), h: Math.max(1, num(i.h, 1)), ...(i.drawing ? { drawing: true } : {}) })),
  };
}

function cleanReminder(v: unknown): Reminder | null {
  if (!isObj(v)) return null;
  const at = num(v.at, NaN);
  const start = num(v.start, NaN);
  if (!(Math.abs(at) < MAX_TIME)) return null;
  return { at, ...(Math.abs(start) < MAX_TIME ? { start } : {}), repeat: REPEATS.includes(v.repeat) ? (v.repeat as Repeat) : "none", ...(v.done ? { done: true } : {}) };
}

export const cleanLabel = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);

/** Notes as read from the vault (or a backup merged into it), made fit to show. */
export function parseNotes(list: unknown[]): Note[] {
  const seen = new Set<string>();
  return objects(list).flatMap((o) => {
    const id = str(o.id) || uuid();
    if (seen.has(id)) return [];
    seen.add(id);
    const created = num(o.created, 0);
    return [
      {
        ...cleanContent(o),
        id,
        color: NOTE_COLORS.some((c) => c.key === o.color) ? (o.color as string) : "",
        labels: [...new Set((Array.isArray(o.labels) ? o.labels : []).map((l) => cleanLabel(str(l))).filter(Boolean))],
        pinned: !!o.pinned,
        reminder: cleanReminder(o.reminder),
        lock: o.lock === "shown" || o.lock === "hidden" ? o.lock : null,
        ...(o.withheld ? { withheld: true as const } : {}),
        created,
        updated: num(o.updated, created),
        versions: objects(o.versions).map((v) => ({ ...cleanContent(v), at: num(v.at, 0) })),
      },
    ];
  });
}
