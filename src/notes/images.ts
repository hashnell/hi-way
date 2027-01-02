// Images in notes: getting them in (pasted, chosen, drawn) and back out for display. What is shown
// lives in the page's memory as blob: URLs, until the vault is locked.

import { useEffect, useState } from "react";
import { noteImageAdd, noteImageGet } from "../api";
import { useVault, vaultOpen } from "../state/vault";
import type { NoteImage } from "./model";

/** What the backend takes (notes.rs). */
const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** Larger pictures are scaled down: a canvas has limits, and nobody reads a note at 50 megapixels. */
const MAX_PIXELS = 25_000_000;
/** Cards show a small copy; sharp up to this width in device pixels. */
const THUMB_WIDTH = 640;

export const canvasBlob = (c: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("The image could not be converted"))), type, quality));

export function drawn(src: ImageBitmap, w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

/** Stores a picture and returns it for a note's `images`. */
export async function storeImage(file: Blob, drawing = false): Promise<NoteImage> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error("This is not a picture Hi-Way can show");
  }
  try {
    let { width: w, height: h } = bmp;
    let blob = file;
    if (!TYPES.includes(file.type) || file.size > MAX_BYTES || w * h > MAX_PIXELS) {
      const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (w * h)));
      const c = drawn(bmp, w * scale, h * scale);
      ({ width: w, height: h } = c);
      blob = await canvasBlob(c, "image/png");
      if (blob.size > MAX_BYTES) blob = await canvasBlob(c, "image/webp", 0.9);
    }
    const id = await noteImageAdd(new Uint8Array(await blob.arrayBuffer()));
    return { id, w, h, ...(drawing && { drawing: true }) };
  } finally {
    bmp.close();
  }
}

/** The pictures in a paste. Text wins where there is both, as in a copy from Word or Excel. */
export function pastedImages(data: DataTransfer | null): File[] {
  if (!data || data.getData("text/plain").trim()) return [];
  return [...data.files].filter((f) => f.type.startsWith("image/"));
}

// ── display ──

type Size = "thumb" | "full";
const urls = new Map<string, Promise<string>>();

/** An image file, by its first bytes: that is all the page knows of it. */
function typeOf(b: Uint8Array): string {
  return b[0] === 0x89 ? "image/png" : b[0] === 0xff ? "image/jpeg" : b[0] === 0x47 ? "image/gif" : "image/webp";
}

export async function loadImage(id: string): Promise<Blob> {
  const bytes = new Uint8Array(await noteImageGet(id));
  return new Blob([bytes], { type: typeOf(bytes) });
}

async function load(id: string, size: Size): Promise<string> {
  const blob = await loadImage(id);
  if (size === "full") return URL.createObjectURL(blob);
  const bmp = await createImageBitmap(blob);
  try {
    if (bmp.width <= THUMB_WIDTH) return URL.createObjectURL(blob);
    return URL.createObjectURL(await canvasBlob(drawn(bmp, THUMB_WIDTH, (bmp.height * THUMB_WIDTH) / bmp.width), "image/webp", 0.9));
  } finally {
    bmp.close();
  }
}

function imageUrl(id: string, size: Size): Promise<string> {
  const key = `${size}:${id}`;
  let url = urls.get(key);
  if (!url) {
    url = load(id, size);
    urls.set(key, url);
    url.catch(() => urls.get(key) === url && urls.delete(key)); // try again next time
  }
  return url;
}

function drop(key: string) {
  void urls.get(key)?.then(URL.revokeObjectURL, () => {});
  urls.delete(key);
}

/** Lets go of images that are not to be seen any more. */
export function forgetImages(ids: string[]) {
  for (const id of ids) for (const size of ["thumb", "full"]) drop(`${size}:${id}`);
}

/** Full-size pictures are large: let go of them when the note is closed. */
export function forgetFullImages() {
  for (const key of [...urls.keys()]) if (key.startsWith("full:")) drop(key);
}

useVault.subscribe((s, prev) => {
  if (prev.state === "unlocked" && s.state !== "unlocked") for (const key of [...urls.keys()]) drop(key);
});

/** The URL to show an image with: null while it loads, or `failed`. */
export function useImage(id: string, size: Size): { url: string | null; failed: boolean } {
  const unlocked = useVault((s) => s.state === "unlocked");
  const [state, setState] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  useEffect(() => {
    setState({ url: null, failed: false });
    if (!unlocked) return;
    let live = true;
    imageUrl(id, size).then(
      (url) => live && setState({ url, failed: false }),
      () => live && setState({ url: null, failed: vaultOpen() }),
    );
    return () => {
      live = false;
    };
  }, [id, size, unlocked]);
  return state;
}
