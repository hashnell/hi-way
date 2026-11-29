export const uuid = () => crypto.randomUUID();

/** Normalizes a rejected invoke value (string, Error, object) into a message. */
export function errMsg(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    if (typeof o.message === "string") return o.message;
    try {
      return JSON.stringify(e);
    } catch {
      /* fallthrough */
    }
  }
  return String(e);
}

export function cls(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

export function formatMtime(t: number | null): string {
  if (t == null) return "";
  const d = new Date(t * 1000);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const isTauri = () => "__TAURI_INTERNALS__" in window && !(window as unknown as { __HIWAY_MOCK__?: boolean }).__HIWAY_MOCK__;

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for webviews without async clipboard permission.
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export async function readClipboard(): Promise<string | null> {
  try {
    return await navigator.clipboard.readText();
  } catch {
    return null;
  }
}

/** Parses "user@host:port" (also accepts "ssh user@host -p 22"). */
export function parseQuickConnect(input: string): { username: string; host: string; port: number } | null {
  let s = input.trim();
  if (!s) return null;
  s = s.replace(/^ssh\s+/, "");
  let port = 22;
  const pFlag = s.match(/\s+-p\s*(\d+)/);
  if (pFlag) {
    port = Number(pFlag[1]);
    s = s.replace(pFlag[0], "").trim();
  }
  let username = "";
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    username = s.slice(0, at);
    s = s.slice(at + 1);
  }
  // [ipv6]:port or host:port
  const v6 = s.match(/^\[([^\]]+)\](?::(\d+))?$/);
  let host = s;
  if (v6) {
    host = v6[1];
    if (v6[2]) port = Number(v6[2]);
  } else {
    const parts = s.split(":");
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      host = parts[0];
      port = Number(parts[1]);
    }
  }
  if (!host || !Number.isFinite(port) || port < 1 || port > 65535) return null;
  return { username, host, port };
}

/**
 * Turns a stream of wheel events into whole zoom steps: +1 per wheel notch up, -1 down.
 * Accumulates so touchpads and high-resolution wheels don't jump several steps per gesture.
 */
export function wheelStepper(stepPx = 100): (ev: WheelEvent) => number {
  let acc = 0;
  return (ev) => {
    const px = ev.deltaMode === WheelEvent.DOM_DELTA_LINE ? ev.deltaY * 33 : ev.deltaMode === WheelEvent.DOM_DELTA_PAGE ? ev.deltaY * stepPx : ev.deltaY;
    if (Math.sign(px) !== Math.sign(acc)) acc = 0;
    acc += px;
    const steps = Math.trunc(acc / stepPx) || (Math.abs(px) >= stepPx / 2 ? Math.sign(px) : 0);
    if (steps) acc = 0;
    return -steps; // wheel up (negative deltaY) → positive
  };
}
