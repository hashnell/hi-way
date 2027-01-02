// A note being edited: what is typed, Undo / Redo, and saving it into the list (and so the vault)
// shortly after each change. It lives outside React: closing the dialog, Escape, locking and
// quitting all have to be able to save what is there.

import { uuid } from "../lib/util";
import { getNotes } from "../state/notes";
import { beforeFlush, listReady } from "../state/vault";
import { type Note, type NoteContent, type NoteMeta, addVersion, contentOf, emptyContent, isEmpty, sameContent } from "./model";
import type { Sel } from "./richtext";

const SAVE_AFTER = 700;
/** typing goes into one Undo step until there is a pause this long */
const STEP_PAUSE = 1000;
const MAX_STEPS = 200;
/** a long stretch of editing leaves an earlier version behind this often */
const VERSION_EVERY = 10 * 60_000;

/** Where the keyboard was: in the text, or in a checkbox item. */
export type Caret = { text: Sel } | { item: string; at: number } | null;

interface Step {
  content: NoteContent;
  caret: Caret;
}

export class NoteDraft {
  readonly id: string;
  content: NoteContent;
  /** where to put the keyboard after Undo / Redo or a change made by a button */
  caret: Caret = null;
  /** goes up when `content` was changed from outside the text field, which then has to show it */
  rendered = 0;

  private meta: NoteMeta;
  private readonly created: number;
  /** it was in the list when it was opened */
  private readonly existed: boolean;
  private past: Step[] = [];
  private future: Step[] = [];
  private lastTag = "";
  private lastChange = 0;
  private dirty = false;
  private timer: number | undefined;
  /** the content an earlier version is made of, at the next save */
  private base: NoteContent;
  private baseAt: number;
  /** when the last one was made; 0 = one is due at the next save */
  private versionAt: number;
  private listeners = new Set<() => void>();
  private stopFlush: () => void;
  private closed = false;
  private deleted = false;
  /** pictures on their way into the note */
  private coming = new Set<Promise<unknown>>();
  tick = 0;

  constructor(note: Note | null, init: Partial<NoteContent & NoteMeta> = {}) {
    this.id = note?.id ?? uuid();
    this.existed = !!note;
    this.created = note?.created ?? Date.now();
    this.content = note ? contentOf(note) : contentOf({ ...emptyContent(), ...init });
    this.meta = { color: init.color ?? "", labels: init.labels ?? [], pinned: !!init.pinned, reminder: init.reminder ?? null, lock: init.lock ?? null };
    this.base = this.content;
    this.baseAt = note?.updated ?? 0;
    this.versionAt = note ? 0 : Date.now();
    this.stopFlush = beforeFlush(() => this.save());
    if (!note && !isEmpty(this.content)) this.touch();
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };
  private emit() {
    this.tick++;
    for (const cb of this.listeners) cb();
  }

  private stored = () => getNotes().notes.find((n) => n.id === this.id);

  // ── what Undo does not cover ──

  /** From the list where the note is in it: a reminder may come up while the note is open. */
  getMeta(): NoteMeta {
    const n = this.stored();
    if (n) this.meta = { color: n.color, labels: n.labels, pinned: n.pinned, reminder: n.reminder, lock: n.lock };
    return this.meta;
  }

  setMeta(patch: Partial<NoteMeta>) {
    this.meta = { ...this.getMeta(), ...patch };
    if (this.stored()) getNotes().setMeta(this.id, patch);
    this.emit();
  }

  // ── content ──

  /**
   * Changes the content. `tag`: changes with the same tag in quick succession are one Undo step.
   * `caret`: where the keyboard is now. `typed`: the text field shows it already.
   */
  change(patch: Partial<NoteContent>, opts: { tag?: string; caret?: Caret; typed?: boolean } = {}) {
    if (this.deleted) return; // an image that took its time
    const now = Date.now();
    const same = !!opts.tag && opts.tag === this.lastTag && now - this.lastChange < STEP_PAUSE;
    if (!same) {
      this.past = [...this.past, { content: this.content, caret: this.caret }].slice(-MAX_STEPS);
    }
    this.future = [];
    this.lastTag = opts.tag ?? "";
    this.lastChange = now;
    this.content = { ...this.content, ...patch };
    if (opts.caret !== undefined) this.caret = opts.caret;
    if (!opts.typed) this.rendered++;
    this.touch();
    this.emit();
  }

  get canUndo() {
    return this.past.length > 0;
  }
  get canRedo() {
    return this.future.length > 0;
  }

  undo() {
    this.step(this.past, this.future);
  }
  redo() {
    this.step(this.future, this.past);
  }
  private step(from: Step[], to: Step[]) {
    const s = from.pop();
    if (!s) return;
    to.push({ content: this.content, caret: this.caret });
    ({ content: this.content, caret: this.caret } = s);
    this.lastTag = "";
    this.rendered++;
    this.touch();
    this.emit();
  }

  // ── saving ──

  private touch() {
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.save(), SAVE_AFTER);
  }

  save() {
    if (!this.dirty) return;
    if (!listReady("notes")) {
      // locked, or just unlocked and the list is not here yet: keep it, and try again
      if (!this.closed) this.touch();
      return;
    }
    clearTimeout(this.timer);
    this.dirty = false;
    const stored = this.stored();
    if (!stored && isEmpty(this.content)) return; // nothing worth keeping so far
    if (stored && sameContent(stored, this.content)) return; // typed and taken back
    const now = Date.now();
    let versions = stored?.versions ?? [];
    if (stored && now - this.versionAt > VERSION_EVERY) {
      versions = addVersion(versions, { ...this.base, at: this.baseAt });
      this.versionAt = now;
    }
    this.base = this.content;
    this.baseAt = now;
    getNotes().put({ ...this.getMeta(), ...this.content, id: this.id, created: this.created, updated: now, versions });
    this.emit();
  }

  /** Goes back to an earlier version; what is there now becomes one itself. */
  restore(v: NoteContent) {
    this.save();
    this.versionAt = 0;
    this.caret = null;
    this.change(contentOf(v));
    this.save();
  }

  /** The note is closed. A new one with nothing in it is not kept. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.save();
    clearTimeout(this.timer);
    this.stopFlush();
    if (!this.existed && isEmpty(this.content) && this.stored()) getNotes().remove(this.id);
  }

  /** `work` puts something into the note when it is done, be it closed by then: `settled` waits for it. */
  waitFor(work: Promise<unknown>) {
    this.coming.add(work);
    const done = () => void this.coming.delete(work);
    work.then(done, done);
  }

  /** Resolves when everything that was put into the closed note is in the list. */
  async settled() {
    while (this.coming.size) await Promise.allSettled(this.coming);
    this.save();
  }

  /** The note was deleted: nothing of it may be saved again. */
  discard() {
    this.closed = this.deleted = true;
    this.dirty = false;
    clearTimeout(this.timer);
    this.stopFlush();
  }
}
