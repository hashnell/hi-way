// The note dialog: title, text or checkboxes, pictures, and the tools below. Everything is saved as
// it is typed; there is nothing to confirm.

import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "../components/Icon";
import { confirmDialog } from "../dialogs/Modal";
import { cls, copyText } from "../lib/util";
import { getNotes, lockNote, useNotes } from "../state/notes";
import { type MenuItem, openModal, showMenu, toast } from "../state/ui";
import { Checklist } from "./Checklist";
import { openDrawing } from "./DrawingDialog";
import { NoteDraft } from "./draft";
import { loadImage, pastedImages, storeImage, useImage } from "./images";
import { openImageViewer } from "./ImageViewer";
import { askToOpen, deleteLocked, openLockDialog } from "./LockDialogs";
import {
  type Note,
  type NoteContent,
  type NoteImage,
  type NoteMeta,
  blockText,
  bodyToItems,
  isEmpty,
  itemsToBody,
  noteColorVar,
  noteName,
  noteText,
} from "./model";
import { ColorPicker, LabelPicker, Popover, ReminderPicker } from "./popovers";
import { formatWhen, REPEATS } from "./reminders";
import { type Sel, clearFormat, endOf, insertText, readBody, renderBody, selectIn } from "./richtext";
import { openVersions } from "./VersionsDialog";

// ── actions shared with the cards ──

/** `note`: as it is in the list, or without `lock` if it is open. */
export async function deleteNote(note: Note | ({ id: string; lock?: undefined } & NoteContent)): Promise<boolean> {
  if (note.lock) return deleteLocked(note);
  const ok = await confirmDialog({
    title: "Delete note?",
    message: (
      <>
        Delete <b>{noteName(note)}</b>
        {note.images.length > 0 && <> and the {note.images.length === 1 ? "picture" : `${note.images.length} pictures`} in it</>}? This cannot be undone.
      </>
    ),
    confirmLabel: "Delete",
    danger: true,
  });
  if (ok) getNotes().remove(note.id);
  return ok;
}

export async function copyNote(n: NoteContent) {
  if (await copyText(noteText(n))) toast.success("Text copied");
  else toast.error("Could not copy the text");
}

// ── pictures ──

/** `alone`: it gets its full shape; several share a grid of equal cells. */
function Picture({ image, alone, onOpen, onDraw, onRemove }: { image: NoteImage; alone: boolean; onOpen: () => void; onDraw: () => void; onRemove: () => void }) {
  const { url, failed } = useImage(image.id, "thumb");
  return (
    <div className="note-pic" style={alone ? { aspectRatio: `${image.w} / ${image.h}` } : undefined}>
      <button type="button" className="note-pic__open" title={image.drawing ? "Edit drawing" : "Show full size"} onClick={onOpen} disabled={failed}>
        {url ? <img src={url} alt={image.drawing ? "Drawing" : "Picture"} draggable={false} /> : failed ? "This picture is missing" : <span className="spinner" />}
      </button>
      <span className="note-pic__tools">
        {!failed && (
          <button type="button" className="icon-btn" title={image.drawing ? "Edit drawing" : "Draw on this picture"} onClick={onDraw}>
            <Icon name="edit" size={14} />
          </button>
        )}
        <button type="button" className="icon-btn" title="Remove picture" onClick={onRemove}>
          <Icon name="trash" size={14} />
        </button>
      </span>
    </div>
  );
}

// ── formatted text ──

function BodyField({ draft, field }: { draft: NoteDraft; field: React.RefObject<HTMLDivElement | null> }) {
  const { rendered } = draft;
  const empty = draft.content.body.length === 1 && draft.content.body[0].k === "p" && !blockText(draft.content.body[0]);

  // the element's contents are ours, not React's: written only when they were changed elsewhere
  useLayoutEffect(() => {
    const el = field.current!;
    renderBody(el, draft.content.body);
    if (draft.caret && "text" in draft.caret) {
      el.focus();
      selectIn(el, draft.caret.text);
    }
  }, [draft, field, rendered]);

  useEffect(() => {
    const el = field.current!;
    const remember = () => {
      const { sel } = readBody(el);
      if (sel) draft.caret = { text: sel };
    };
    const read = (tag: string) => {
      const { body, sel, clean } = readBody(el);
      if (clean && JSON.stringify(body) === JSON.stringify(draft.content.body)) return;
      draft.change({ body }, { tag, caret: sel && { text: sel }, typed: clean });
    };
    const before = (e: InputEvent) => {
      if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
        e.preventDefault();
        if (e.inputType === "historyUndo") draft.undo();
        else draft.redo();
      } else if (e.inputType === "insertLineBreak") {
        // Shift+Enter: a line is a line
        e.preventDefault();
        document.execCommand("insertParagraph");
      } else if (e.inputType === "insertFromDrop") {
        e.preventDefault(); // may bring in foreign markup
      } else remember();
    };
    const input = (e: Event) => {
      if (e instanceof InputEvent && e.isComposing) return;
      const type = e instanceof InputEvent ? e.inputType : "";
      read(type === "insertText" ? "type" : type.startsWith("delete") ? "delete" : "");
    };
    const composed = () => read("type");
    el.addEventListener("beforeinput", before);
    el.addEventListener("input", input);
    el.addEventListener("compositionend", composed);
    el.addEventListener("blur", remember);
    return () => {
      el.removeEventListener("beforeinput", before);
      el.removeEventListener("input", input);
      el.removeEventListener("compositionend", composed);
      el.removeEventListener("blur", remember);
    };
  }, [draft, field]);

  return (
    <div
      ref={field}
      className={cls("note-text", empty && "note-text--empty")}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label="Note"
      data-placeholder="Take a note…"
      spellCheck={false}
    />
  );
}

function FormatBar({ draft, field }: { draft: NoteDraft; field: React.RefObject<HTMLDivElement | null> }) {
  const [, update] = useState(0);
  useEffect(() => {
    const on = () => update((n) => n + 1);
    document.addEventListener("selectionchange", on);
    return () => document.removeEventListener("selectionchange", on);
  }, []);

  const el = field.current;
  const focused = !!el && el.contains(document.activeElement);
  const sel = focused ? readBody(el).sel : null;
  const kind = sel ? draft.content.body[sel.from.b]?.k : undefined;

  /** Runs `f` on the selection, or on where the keyboard last was. */
  const withSel = (f: (sel: Sel) => void) => {
    const last = draft.caret && "text" in draft.caret ? draft.caret.text : endOf(draft.content.body);
    f(sel ?? last);
  };
  const setKind = (k: "p" | "h1" | "h2") =>
    withSel((s) =>
      draft.change(
        { body: draft.content.body.map((b, i) => (i >= s.from.b && i <= s.to.b ? { ...b, k } : b)) },
        { caret: { text: s } },
      ),
    );
  const mark = (command: string) =>
    withSel((s) => {
      if (!focused && el) {
        el.focus();
        selectIn(el, s);
      }
      document.execCommand("styleWithCSS", false, "false");
      document.execCommand(command);
    });

  const button = (label: ReactNode, title: string, on: boolean, run: () => void) => (
    <button type="button" className={cls("icon-btn note-format__btn", on && "icon-btn--on")} title={title} aria-pressed={on} onMouseDown={(e) => e.preventDefault()} onClick={run}>
      {label}
    </button>
  );
  const active = (command: string) => focused && document.queryCommandState(command);
  return (
    <div className="note-format" role="toolbar" aria-label="Formatting">
      {button("H1", "Heading", kind === "h1", () => setKind(kind === "h1" ? "p" : "h1"))}
      {button("H2", "Small heading", kind === "h2", () => setKind(kind === "h2" ? "p" : "h2"))}
      {button("Aa", "Normal text", kind === "p", () => setKind("p"))}
      <span className="note-bar__sep" />
      {button(<b>B</b>, "Bold (Ctrl+B)", active("bold"), () => mark("bold"))}
      {button(<i>I</i>, "Italic (Ctrl+I)", active("italic"), () => mark("italic"))}
      {button(<u>U</u>, "Underline (Ctrl+U)", active("underline"), () => mark("underline"))}
      <span className="note-bar__sep" />
      {button("Clear", "Clear formatting", false, () => withSel((s) => draft.change({ body: clearFormat(draft.content.body, s) }, { caret: { text: s } })))}
    </div>
  );
}

// ── the dialog ──

type Open = "color" | "reminder" | "labels" | null;

function NoteEditor({ draft, close }: { draft: NoteDraft; close: () => void }) {
  useSyncExternalStore(draft.subscribe, () => draft.tick);
  const stored = useNotes((s) => s.notes.find((n) => n.id === draft.id));
  const meta = draft.getMeta();
  const { content } = draft;
  const [open, setOpen] = useState<Open>(null);
  const [format, setFormat] = useState(false);
  const [adding, setAdding] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const isList = content.mode === "list";

  useEffect(() => {
    // after the browser is done with the click that opened the dialog
    const t = setTimeout(() => {
      if (root.current?.contains(document.activeElement)) return;
      if (body.current) {
        body.current.focus();
        selectIn(body.current, endOf(draft.content.body));
      } else (root.current?.querySelector<HTMLElement>(".check-row textarea") ?? root.current)?.focus();
    }, 0);
    return () => clearTimeout(t);
  }, [draft]);

  const focusText = () => requestAnimationFrame(() => (body.current ?? root.current?.querySelector<HTMLElement>(".check-row textarea"))?.focus());
  const closePopover = () => {
    setOpen(null);
    focusText();
  };

  const store = (blob: Blob, drawing: boolean, put: (image: NoteImage) => NoteImage[]) => {
    const work = async () => {
      setAdding((n) => n + 1);
      try {
        const image = await storeImage(blob, drawing);
        draft.change({ images: put(image) }, { typed: true });
      } catch (e) {
        toast.error("Could not add the picture", e);
      } finally {
        setAdding((n) => n - 1);
      }
    };
    const done = work();
    draft.waitFor(done);
    return done;
  };
  const addImages = (list: Iterable<Blob>) => {
    const work = async () => {
      for (const f of list) await store(f, false, (image) => [...draft.content.images, image]);
    };
    draft.waitFor(work());
  };

  const addDrawing = async () => {
    const blob = await openDrawing({ base: null });
    if (blob) await store(blob, true, (image) => [...draft.content.images, image]);
    focusText();
  };
  const drawOn = async (image: NoteImage) => {
    let base: Blob;
    try {
      base = await loadImage(image.id);
    } catch (e) {
      return toast.error("Could not open the picture", e);
    }
    const blob = await openDrawing({ base, erasable: !!image.drawing });
    // it is a new picture in the place of the old one
    if (blob) await store(blob, !!image.drawing, (next) => draft.content.images.map((x) => (x.id === image.id ? next : x)));
  };

  const toggleMode = () => {
    if (isList) {
      const next = itemsToBody(content.items);
      draft.change({ mode: "text", body: next }, { caret: { text: endOf(next) } });
    } else {
      const items = bodyToItems(content.body);
      const last = items[items.length - 1];
      setFormat(false);
      draft.change({ mode: "list", items }, { caret: { item: last.id, at: last.text.length } });
    }
  };

  const moreMenu = (e: React.MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = [
      { label: "Add label…", onClick: () => setOpen("labels") },
      { label: "Add drawing…", onClick: () => void addDrawing() },
      { label: isList ? "Hide checkboxes" : "Show checkboxes", onClick: toggleMode },
      { label: "Version history…", disabled: !stored?.versions.length, onClick: () => openVersions(draft) },
      { separator: true },
      { label: "Copy text", disabled: isEmpty(content), onClick: () => void copyNote(content) },
      {
        label: "Make a copy",
        disabled: isEmpty(content),
        onClick: () => {
          draft.save();
          getNotes().duplicate(draft.id);
          toast.success("Note copied");
        },
      },
      {
        label: "Delete note…",
        danger: true,
        onClick: async () => {
          if (isEmpty(content) && !stored) return close();
          if (!(await deleteNote({ id: draft.id, ...draft.content }))) return focusText();
          draft.discard();
          close();
        },
      },
    ];
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, items);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    // a search or name field in a popover has its own undo
    if (e.target instanceof Element && e.target.closest(".note-pop")) return;
    const undo = e.code === "KeyZ" && !e.shiftKey;
    if (undo || e.code === "KeyY" || (e.code === "KeyZ" && e.shiftKey)) {
      e.preventDefault();
      if (undo) draft.undo();
      else draft.redo();
    } else if (e.key === "Enter") {
      e.preventDefault();
      close();
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const images = pastedImages(e.clipboardData);
    if (images.length) {
      e.preventDefault();
      addImages(images);
      return;
    }
    const el = body.current;
    if (!el || !(e.target instanceof Node) || !el.contains(e.target)) return;
    e.preventDefault(); // as plain text: no foreign markup
    const text = e.clipboardData.getData("text/plain");
    const { sel } = readBody(el);
    if (!text || !sel) return;
    draft.caret = { text: sel };
    const next = insertText(draft.content.body, sel, text);
    draft.change({ body: next.body }, { caret: { text: next.sel } });
  };

  const tool = (icon: string, title: string, run: (e: React.MouseEvent<HTMLElement>) => void, opts: { on?: boolean; disabled?: boolean } = {}) => (
    <button
      type="button"
      className={cls("icon-btn", opts.on && "icon-btn--on")}
      title={title}
      aria-label={title}
      disabled={opts.disabled}
      onMouseDown={(e) => e.preventDefault()} // the keyboard stays in the text
      onClick={run}
    >
      <Icon name={icon} />
    </button>
  );
  const popover = (which: Open, button: ReactNode, contents: ReactNode) => (
    <span className="note-pop-anchor">
      {button}
      {open === which && <Popover onClose={closePopover}>{contents}</Popover>}
    </span>
  );
  const toggle = (which: Open) => () => (open === which ? closePopover() : setOpen(which));
  const setMeta = (patch: Partial<NoteMeta>) => draft.setMeta(patch);
  const { reminder } = meta;
  const openLock = () =>
    void openLockDialog({
      lock: meta.lock,
      onLock: (lock) => {
        setMeta({ lock });
        close(); // which puts the lock in force
        toast.success("Note locked");
      },
      onRemove: meta.lock
        ? () => {
            setMeta({ lock: null });
            toast.success("Lock removed");
            focusText();
          }
        : undefined,
    });

  return (
    <div
      ref={root}
      className={cls("modal note-edit", meta.color && "note--tinted")}
      style={{ background: noteColorVar(meta.color) }}
      role="dialog"
      aria-modal="true"
      aria-label="Note"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
    >
      <div className="note-edit__scroll">
        {content.images.length > 0 && (
          <div className={cls("note-pics", content.images.length > 1 && "note-pics--many")}>
            {content.images.map((im, i) => (
              <Picture
                key={`${im.id}:${i}`}
                image={im}
                alone={content.images.length === 1}
                onOpen={() => (im.drawing ? void drawOn(im) : openImageViewer(content.images, i))}
                onDraw={() => void drawOn(im)}
                onRemove={() => draft.change({ images: draft.content.images.filter((_, j) => j !== i) }, { typed: true })}
              />
            ))}
          </div>
        )}
        {adding > 0 && (
          <div className="note-edit__adding muted">
            <span className="spinner" /> Adding picture…
          </div>
        )}
        <div className="note-edit__top">
          <input
            className="note-edit__title"
            placeholder="Title"
            value={content.title}
            spellCheck={false}
            onFocus={() => (draft.caret = null)}
            onChange={(e) => draft.change({ title: e.target.value }, { tag: "title", caret: null, typed: true })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.ctrlKey) {
                e.preventDefault();
                focusText();
              }
            }}
          />
          {tool("pin", meta.pinned ? "Unpin note" : "Pin note", () => setMeta({ pinned: !meta.pinned }), { on: meta.pinned })}
        </div>
        {isList ? <Checklist draft={draft} /> : <BodyField draft={draft} field={body} />}
        <div className="note-edit__foot">
          {meta.lock && (
            <span className="note-chip">
              <button type="button" className="note-chip__main" title="Change or remove the lock" onClick={openLock}>
                <Icon name="lock" size={12} /> Locked again when closed
              </button>
            </span>
          )}
          {reminder && (
            <span className={cls("note-chip", reminder.done && "note-chip--done")}>
              <button type="button" className="note-chip__main" title="Change reminder" onClick={() => setOpen("reminder")}>
                <Icon name="bell" size={12} /> {formatWhen(reminder.at)}
                {reminder.repeat !== "none" && ` · ${REPEATS.find((r) => r.key === reminder.repeat)?.name.toLowerCase()}`}
              </button>
              <button type="button" className="note-chip__x" title="Remove reminder" onClick={() => setMeta({ reminder: null })}>
                ✕
              </button>
            </span>
          )}
          {meta.labels.map((l) => (
            <span key={l} className="note-chip">
              <button type="button" className="note-chip__main" title="Change labels" onClick={() => setOpen("labels")}>
                {l}
              </button>
              <button type="button" className="note-chip__x" title="Remove label" onClick={() => setMeta({ labels: meta.labels.filter((x) => x !== l) })}>
                ✕
              </button>
            </span>
          ))}
          {stored && <span className="note-edit__when muted">Edited {formatWhen(stored.updated)}</span>}
        </div>
      </div>
      {format && !isList && <FormatBar draft={draft} field={body} />}
      <div className="note-bar">
        {tool("format", isList ? "Formatting (not for checkboxes)" : "Formatting", () => (setFormat(!format), focusText()), { on: format, disabled: isList })}
        {popover("color", tool("palette", "Background colour", toggle("color"), { on: open === "color" }), <ColorPicker value={meta.color} onPick={(color) => setMeta({ color })} />)}
        {popover(
          "reminder",
          tool("bell", "Remind me", toggle("reminder"), { on: open === "reminder" }),
          <ReminderPicker value={reminder} onPick={(r) => (setMeta({ reminder: r }), closePopover())} />,
        )}
        {tool("image", "Add picture (or paste a screenshot with Ctrl+V)", () => files.current?.click())}
        {tool("lock", meta.lock ? "Change or remove the lock" : "Lock with the master password", openLock, { on: !!meta.lock, disabled: isEmpty(content) })}
        {popover("labels", tool("more", "More", moreMenu), <LabelPicker value={meta.labels} onChange={(labels) => setMeta({ labels })} />)}
        <span className="note-bar__sep" />
        {tool("undo", "Undo (Ctrl+Z)", () => draft.undo(), { disabled: !draft.canUndo })}
        {tool("redo", "Redo (Ctrl+Y)", () => draft.redo(), { disabled: !draft.canRedo })}
        <button type="button" className="btn note-bar__close" title="Close (Esc)" onClick={close}>
          Close
        </button>
        <input
          ref={files}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const list = [...(e.target.files ?? [])];
            e.target.value = ""; // so that the same file can be chosen again
            addImages(list);
          }}
        />
      </div>
    </div>
  );
}

/** ids of the notes that are open, or asked the password for */
const onScreen = new Set<string>();

/** Opens a note, or a new one (`init`: what it starts with, such as a pasted picture). */
export async function openNote(note: Note | null, init?: Partial<NoteContent & NoteMeta>) {
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const back = () => requestAnimationFrame(() => before?.isConnected && before.focus());
  if (note) {
    // twice, each would save over what was typed in the other
    if (onScreen.has(note.id)) return;
    if (note.lock) {
      onScreen.add(note.id);
      const open = await askToOpen(note);
      if (!open) {
        onScreen.delete(note.id);
        return back();
      }
      note = open;
    }
  }
  const draft = new NoteDraft(note, init);
  onScreen.add(draft.id);
  const done = () => {
    onScreen.delete(draft.id);
    draft.close();
    if (draft.getMeta().lock) lockNote(draft.id, draft.settled());
    back();
  };
  openModal(
    (close) => (
      <NoteEditor
        draft={draft}
        close={() => {
          done();
          close();
        }}
      />
    ),
    done,
    { clickAway: true },
  );
}

/** A new note with the given pictures: for a paste into the list. */
export async function openNoteWithImages(files: Blob[]) {
  const images: NoteImage[] = [];
  for (const f of files) {
    try {
      images.push(await storeImage(f));
    } catch (e) {
      toast.error("Could not add the picture", e);
    }
  }
  if (images.length) await openNote(null, { images });
}

/** A new note that starts as a drawing. */
export async function openNoteWithDrawing() {
  const blob = await openDrawing({ base: null });
  if (!blob) return;
  try {
    await openNote(null, { images: [await storeImage(blob, true)] });
  } catch (e) {
    toast.error("Could not add the drawing", e);
  }
}
