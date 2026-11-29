import { create } from "zustand";
import { type TransferProgress, sftpDownload, sftpUpload, transferCancel } from "../api";
import { errMsg, uuid } from "../lib/util";
import { toast } from "../state/ui";

export type TransferStatus = "queued" | "running" | "done" | "error" | "cancelled";

export interface Transfer {
  id: string;
  paneId: string;
  sftpId: string;
  dir: "up" | "down";
  name: string;
  src: string;
  dst: string;
  bytes: number;
  total: number;
  currentFile: string;
  status: TransferStatus;
  error?: string;
  startedAt?: number;
  endedAt?: number;
  speed: number; // bytes/sec (smoothed)
}

const MAX_CONCURRENT = 2;
const doneHooks = new Map<string, () => void>();
const failHooks = new Map<string, () => void>();
const samples = new Map<string, { t: number; b: number; lastFlush: number }>();

interface TransferState {
  items: Transfer[];
  patch: (id: string, p: Partial<Transfer>) => void;
}

export const useTransfers = create<TransferState>((set) => ({
  items: [],
  patch: (id, p) => set((s) => ({ items: s.items.map((t) => (t.id === id ? { ...t, ...p } : t)) })),
}));

const get = () => useTransfers.getState();

export function enqueueTransfer(
  t: Pick<Transfer, "paneId" | "sftpId" | "dir" | "name" | "src" | "dst">,
  onDone?: () => void,
  /** called when the transfer fails or is cancelled */
  onFail?: () => void,
): string {
  const id = uuid();
  if (onDone) doneHooks.set(id, onDone);
  if (onFail) failHooks.set(id, onFail);
  useTransfers.setState((s) => ({
    items: [...s.items, { ...t, id, bytes: 0, total: 0, currentFile: "", status: "queued", speed: 0 }],
  }));
  pump();
  return id;
}

function pump() {
  const items = get().items;
  let running = items.filter((t) => t.status === "running").length;
  for (const t of items) {
    if (running >= MAX_CONCURRENT) break;
    if (t.status === "queued") {
      running++;
      run(t);
    }
  }
}

function onProgress(id: string, p: TransferProgress) {
  const now = performance.now();
  const s = samples.get(id) ?? { t: now, b: 0, lastFlush: 0 };
  const cur = get().items.find((x) => x.id === id);
  if (!cur || cur.status !== "running") return;
  let speed = cur.speed;
  const dt = now - s.t;
  if (dt >= 300) {
    const inst = ((p.bytes - s.b) / dt) * 1000;
    speed = speed ? speed * 0.6 + inst * 0.4 : inst;
    s.t = now;
    s.b = p.bytes;
  }
  samples.set(id, s);
  if (now - s.lastFlush < 120 && !p.done) return; // throttle re-renders
  s.lastFlush = now;
  get().patch(id, { bytes: p.bytes, total: p.total, currentFile: p.currentFile, speed });
}

function run(t: Transfer) {
  get().patch(t.id, { status: "running", startedAt: Date.now() });
  samples.set(t.id, { t: performance.now(), b: 0, lastFlush: 0 });
  const cb = (p: TransferProgress) => onProgress(t.id, p);
  const p = t.dir === "down" ? sftpDownload(t.sftpId, t.src, t.dst, t.id, cb) : sftpUpload(t.sftpId, t.src, t.dst, t.id, cb);
  p.then(() => {
    const cur = get().items.find((x) => x.id === t.id);
    get().patch(t.id, { status: "done", endedAt: Date.now(), bytes: cur?.total || cur?.bytes || 0 });
    doneHooks.get(t.id)?.();
  })
    .catch((e) => {
      const msg = errMsg(e);
      if (msg.includes("CANCELLED")) get().patch(t.id, { status: "cancelled", endedAt: Date.now() });
      else {
        get().patch(t.id, { status: "error", error: msg, endedAt: Date.now() });
        toast.error(`${t.dir === "down" ? "Download" : "Upload"} of ${t.name} failed`, msg);
      }
      failHooks.get(t.id)?.();
    })
    .finally(() => {
      doneHooks.delete(t.id);
      failHooks.delete(t.id);
      samples.delete(t.id);
      pump();
    });
}

export function cancelTransfer(id: string) {
  const t = get().items.find((x) => x.id === id);
  if (!t) return;
  if (t.status === "queued") {
    get().patch(id, { status: "cancelled", endedAt: Date.now() });
    doneHooks.delete(id);
    failHooks.get(id)?.();
    failHooks.delete(id);
  } else if (t.status === "running") {
    transferCancel(id).catch((e) => toast.error("Cancel failed", e));
  }
}

export function clearFinished(paneId: string) {
  useTransfers.setState((s) => ({
    items: s.items.filter((t) => t.paneId !== paneId || t.status === "queued" || t.status === "running"),
  }));
}

export function cancelAllForPane(paneId: string) {
  for (const t of get().items) if (t.paneId === paneId) cancelTransfer(t.id);
}
