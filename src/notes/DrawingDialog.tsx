// Drawing with the mouse, a pen or a finger: a new sheet, a drawing made before, or on top of a
// picture (an arrow on a screenshot…). The result is a picture; strokes are not kept apart.

import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { Modal } from "../dialogs/Modal";
import { cls } from "../lib/util";
import { openModal, toast } from "../state/ui";
import { canvasBlob } from "./images";

type Tool = "pen" | "marker" | "eraser";
interface Stroke {
  tool: Tool;
  color: string;
  width: number;
  points: [number, number][];
}

/** A new sheet, in pixels; also what stroke widths are measured against. */
const SHEET = { w: 1200, h: 750 };
const PAPER = "#ffffff";
const COLORS = ["#1e232b", "#e5534b", "#f0883e", "#f5b82e", "#2f9e5b", "#2aa79b", "#2f7de1", "#8a5cd6", "#ffffff"];
const SIZES = [3, 7, 16];
const TOOLS: { key: Tool; icon: string; name: string; factor: number }[] = [
  { key: "pen", icon: "edit", name: "Pen", factor: 1 },
  { key: "marker", icon: "marker", name: "Highlighter", factor: 4 },
  { key: "eraser", icon: "eraser", name: "Eraser", factor: 4 },
];

interface Options {
  /** what to draw on; null = a new sheet */
  base: Blob | null;
  /** the eraser works on `base` too: it is a drawing, not a picture */
  erasable?: boolean;
}

function trace(g: CanvasRenderingContext2D, s: Stroke) {
  const [first, ...rest] = s.points;
  g.save();
  g.lineCap = g.lineJoin = "round";
  g.lineWidth = s.width;
  g.strokeStyle = s.color;
  if (s.tool === "eraser") g.globalCompositeOperation = "destination-out";
  if (s.tool === "marker") g.globalAlpha = 0.35;
  g.beginPath();
  g.moveTo(...first);
  if (!rest.length) g.lineTo(first[0] + 0.01, first[1]);
  rest.forEach(([x, y], i) => {
    const next = rest[i + 1];
    if (next) g.quadraticCurveTo(x, y, (x + next[0]) / 2, (y + next[1]) / 2);
    else g.lineTo(x, y);
  });
  g.stroke();
  g.restore();
}

/** The sheet with everything on it, outside React: Escape has to be able to save it too. */
class Sheet {
  readonly view: HTMLCanvasElement;
  readonly scale: number;
  private readonly ink: HTMLCanvasElement;
  private strokes: Stroke[] = [];
  private undone: Stroke[] = [];
  private live: Stroke | null = null;
  private frame = 0;
  onChange = () => {};

  constructor(
    private readonly base: ImageBitmap | null,
    private readonly erasable: boolean,
    private readonly type: string,
  ) {
    const make = () => {
      const c = document.createElement("canvas");
      c.width = base?.width ?? SHEET.w;
      c.height = base?.height ?? SHEET.h;
      return c;
    };
    this.view = make();
    this.ink = make();
    this.scale = Math.max(this.view.width, this.view.height) / SHEET.w;
    this.redraw();
  }

  get canUndo() {
    return this.strokes.length > 0;
  }
  get canRedo() {
    return this.undone.length > 0;
  }

  private redraw() {
    const g = this.ink.getContext("2d")!;
    g.clearRect(0, 0, this.ink.width, this.ink.height);
    if (this.base && this.erasable) g.drawImage(this.base, 0, 0);
    for (const s of this.strokes) trace(g, s);
    this.paint();
  }

  private paint() {
    const g = this.view.getContext("2d")!;
    g.fillStyle = PAPER;
    g.fillRect(0, 0, this.view.width, this.view.height);
    if (this.base && !this.erasable) g.drawImage(this.base, 0, 0);
    g.drawImage(this.ink, 0, 0);
    if (this.live && this.live.tool !== "eraser") trace(g, this.live);
  }

  start(s: Stroke) {
    this.live = s;
    this.extend([]);
  }
  extend(points: [number, number][]) {
    if (!this.live) return;
    this.live.points.push(...points);
    if (this.live.tool === "eraser") trace(this.ink.getContext("2d")!, this.live);
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.paint());
  }
  end() {
    if (!this.live) return;
    if (this.live.tool !== "eraser") trace(this.ink.getContext("2d")!, this.live);
    this.strokes.push(this.live);
    this.undone = [];
    this.live = null;
    cancelAnimationFrame(this.frame);
    this.paint();
    this.onChange();
  }

  undo() {
    const s = this.strokes.pop();
    if (s) this.undone.push(s);
    this.redraw();
    this.onChange();
  }
  redo() {
    const s = this.undone.pop();
    if (s) this.strokes.push(s);
    this.redraw();
    this.onChange();
  }

  /** The finished picture; null if nothing was drawn. */
  async result(): Promise<Blob | null> {
    this.end();
    if (!this.strokes.length) return null;
    this.paint();
    return canvasBlob(this.view, this.type, 0.92);
  }
}

function DrawingDialog({ sheet, title, done, cancel }: { sheet: Sheet; title: string; done: () => void; cancel: () => void }) {
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(COLORS[sheet.scale !== 1 || title !== "Drawing" ? 1 : 0]);
  const [size, setSize] = useState(SIZES[1]);
  const [, update] = useState(0);
  const holder = useRef<HTMLDivElement>(null);

  useEffect(() => {
    sheet.onChange = () => update((n) => n + 1);
    const { view } = sheet;
    view.className = "note-sheet";
    holder.current!.replaceChildren(view);
  }, [sheet]);

  useEffect(() => {
    const { view } = sheet;
    const at = (e: PointerEvent): [number, number] => {
      const r = view.getBoundingClientRect();
      return [((e.clientX - r.left) * view.width) / r.width, ((e.clientY - r.top) * view.height) / r.height];
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      view.setPointerCapture(e.pointerId);
      const { factor } = TOOLS.find((t) => t.key === tool)!;
      sheet.start({ tool, color, width: size * factor * sheet.scale, points: [at(e)] });
    };
    const move = (e: PointerEvent) => {
      if (!view.hasPointerCapture(e.pointerId)) return;
      const all = e.getCoalescedEvents();
      sheet.extend((all.length ? all : [e]).map(at));
    };
    const up = () => sheet.end();
    view.addEventListener("pointerdown", down);
    view.addEventListener("pointermove", move);
    view.addEventListener("pointerup", up);
    view.addEventListener("pointercancel", up);
    return () => {
      view.removeEventListener("pointerdown", down);
      view.removeEventListener("pointermove", move);
      view.removeEventListener("pointerup", up);
      view.removeEventListener("pointercancel", up);
    };
  }, [sheet, tool, color, size]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.code === "KeyZ" && !e.shiftKey) sheet.undo();
    else if (e.code === "KeyY" || e.code === "KeyZ") sheet.redo();
    else return;
    e.preventDefault();
  };

  return (
    <Modal
      title={title}
      onClose={done}
      width={1040}
      className="note-draw"
      onKeyDown={onKeyDown}
      footer={
        <>
          <button className="btn" onClick={cancel}>
            Discard
          </button>
          <button className="btn btn--primary" onClick={done}>
            Done
          </button>
        </>
      }
    >
      <div className="note-draw__bar">
        {TOOLS.map((t) => (
          <button key={t.key} type="button" className={cls("icon-btn", tool === t.key && "icon-btn--on")} title={t.name} aria-pressed={tool === t.key} onClick={() => setTool(t.key)}>
            <Icon name={t.icon} />
          </button>
        ))}
        <span className="note-bar__sep" />
        {SIZES.map((s, i) => (
          <button key={s} type="button" className={cls("icon-btn", size === s && "icon-btn--on")} title={["Thin", "Medium", "Thick"][i]} aria-pressed={size === s} onClick={() => setSize(s)}>
            <span className="note-draw__size" style={{ width: 4 + i * 4, height: 4 + i * 4 }} />
          </button>
        ))}
        <span className="note-bar__sep" />
        {COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={cls("note-color", c === color && tool !== "eraser" && "note-color--on")}
            style={{ background: c }}
            title="Colour"
            aria-label={`Colour ${c}`}
            aria-pressed={c === color}
            onClick={() => {
              setColor(c);
              if (tool === "eraser") setTool("pen");
            }}
          />
        ))}
        <span className="note-bar__sep" />
        <button type="button" className="icon-btn" title="Undo (Ctrl+Z)" disabled={!sheet.canUndo} onClick={() => sheet.undo()}>
          <Icon name="undo" />
        </button>
        <button type="button" className="icon-btn" title="Redo (Ctrl+Y)" disabled={!sheet.canRedo} onClick={() => sheet.redo()}>
          <Icon name="redo" />
        </button>
      </div>
      <div ref={holder} className="note-draw__sheet" />
    </Modal>
  );
}

/** Lets the user draw. Resolves to the picture, or null if nothing was drawn or it was discarded. */
export async function openDrawing({ base, erasable = false }: Options): Promise<Blob | null> {
  let bmp: ImageBitmap | null = null;
  try {
    if (base) bmp = await createImageBitmap(base);
  } catch (e) {
    toast.error("Could not open the picture", e);
    return null;
  }
  // a photo stays a JPEG: as a PNG it would be several times larger
  const sheet = new Sheet(bmp, erasable, base?.type === "image/jpeg" ? "image/jpeg" : "image/png");
  const title = !base || erasable ? "Drawing" : "Draw on picture";
  return new Promise((resolve) => {
    // Escape keeps the drawing, like Done: it is easier to delete one than to draw it again
    const save = () => {
      sheet.result().then(resolve, (e) => {
        toast.error("Could not save the drawing", e);
        resolve(null);
      });
    };
    openModal(
      (close) => (
        <DrawingDialog
          sheet={sheet}
          title={title}
          done={() => (save(), close())}
          cancel={() => (resolve(null), close())}
        />
      ),
      save,
    );
  }).finally(() => bmp?.close()) as Promise<Blob | null>;
}
