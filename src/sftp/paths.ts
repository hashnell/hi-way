// Path helpers. Remote paths are POSIX; local paths use the native separator
// detected from the listed paths (Windows "\" vs "/").

export function posixJoin(dir: string, name: string): string {
  if (!dir || dir === "/") return "/" + name;
  return dir.replace(/\/+$/, "") + "/" + name;
}

export function posixParent(p: string): string | null {
  if (!p || p === "/") return null;
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  if (i < 0) return null;
  return i === 0 ? "/" : t.slice(0, i);
}

export function localSep(p: string): "\\" | "/" {
  return p.includes("\\") || /^[A-Za-z]:/.test(p) ? "\\" : "/";
}

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/**
 * Invisible characters that reorder how text is displayed: with U+202E (RIGHT-TO-LEFT OVERRIDE),
 * "invoice‮fdp.exe" shows as "invoiceexe.pdf". Same set as `is_bidi_control` in sftp.rs.
 */
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;

/** A (server-supplied) file name for display: bidi controls are shown as "�" instead of reordering it. */
export function displayName(name: string): string {
  return name.replace(BIDI_CONTROLS, "�");
}

/**
 * A remote file name (from the possibly malicious server) as one harmless local path
 * component, or null if it can never be a legitimate POSIX file name.
 * Blocks `..\..\x`, `C:\x`, `\\host\share`, `a:stream`, device names, trailing dots.
 * Keep in sync with `safe_local_name` in src-tauri/src/sftp.rs (the backend re-checks).
 */
export function safeLocalName(name: string): string | null {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) return null;
  // eslint-disable-next-line no-control-regex
  let out = name.replace(/[<>:"\\|?*\u0000-\u001f\u007f-\u009f]/g, "_").replace(BIDI_CONTROLS, "_");
  const keep = out.replace(/[. ]+$/, "").length;
  out = out.slice(0, keep) + "_".repeat(out.length - keep);
  if (RESERVED.test(out.split(".")[0].replace(/ +$/, ""))) out = "_" + out;
  return out;
}

/**
 * The form in which two names are one file: Windows ignores letter case. (Upper case first, so
 * that letters with more than one lower-case form meet too.)
 */
export function nameKey(name: string, ignoreCase: boolean): string {
  return ignoreCase ? name.toUpperCase().toLowerCase() : name;
}

/**
 * Names for the items of one transfer such that no two are the same file in the destination: a
 * server can hold both `README` and `readme`, and the later one then becomes `readme (2)`
 * instead of silently replacing the first. New names also stay clear of those in `avoid`.
 * Keep in sync with `distinct_names` in src-tauri/src/sftp.rs, which does this inside folders.
 */
export function distinctNames(items: { name: string; isDir: boolean }[], ignoreCase: boolean, avoid: string[] = []): string[] {
  const used = new Set<string>();
  const taken = items.map(({ name }) => {
    const key = nameKey(name, ignoreCase);
    return used.has(key) || !used.add(key);
  });
  for (const n of avoid) used.add(nameKey(n, ignoreCase));
  return items.map(({ name, isDir }, i) => {
    if (!taken[i]) return name;
    const dot = isDir ? -1 : name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let n = 2; ; n++) {
      const candidate = `${stem} (${n})${ext}`;
      const key = nameKey(candidate, ignoreCase);
      if (used.has(key)) continue;
      used.add(key);
      return candidate;
    }
  });
}

export function localJoin(dir: string, name: string): string {
  const sep = localSep(dir);
  return dir.endsWith(sep) || dir.endsWith("/") ? dir + name : dir + sep + name;
}

function isWinRoot(p: string) {
  return /^[A-Za-z]:[\\/]?$/.test(p) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(p);
}

export function localParent(p: string): string | null {
  const sep = localSep(p);
  if (sep === "/") return posixParent(p);
  if (isWinRoot(p)) return null;
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
  if (i < 0) return null;
  const parent = t.slice(0, i);
  return /^[A-Za-z]:$/.test(parent) ? parent + "\\" : parent;
}

const ARCHIVE = /^(.+?)(\.tar\.(?:gz|bz2|xz|zst)|\.(?:tgz|tbz2?|txz|tzst|tar|zip|gz|bz2|xz))$/is;

/** The name of an archive without its ending; null if it is none that can be extracted. Keep in
 * sync with `KINDS` in src-tauri/src/sftp/archive.rs. */
export const archiveStem = (name: string): string | null => ARCHIVE.exec(name)?.[1] ?? null;

export function baseName(p: string): string {
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  return i >= 0 ? t.slice(i + 1) : t;
}

export interface Crumb {
  label: string;
  path: string;
}

export function crumbs(p: string, local: boolean): Crumb[] {
  if (!p) return [];
  const sep = local ? localSep(p) : "/";
  if (sep === "/") {
    const parts = p.split("/").filter(Boolean);
    const out: Crumb[] = [{ label: "/", path: "/" }];
    let acc = "";
    for (const part of parts) {
      acc += "/" + part;
      out.push({ label: part, path: acc });
    }
    return out;
  }
  const parts = p.split(/[\\/]/).filter(Boolean);
  const out: Crumb[] = [];
  let acc = "";
  parts.forEach((part, i) => {
    if (i === 0) {
      acc = /^[A-Za-z]:$/.test(part) ? part + "\\" : "\\\\" + part;
      out.push({ label: acc.replace(/\\$/, ""), path: acc });
    } else {
      acc = acc.endsWith("\\") ? acc + part : acc + "\\" + part;
      out.push({ label: part, path: acc });
    }
  });
  return out;
}

export interface PathSteps {
  /** levels to go up first */
  ups: number;
  /** then folder names to go down into */
  downs: string[];
}

/**
 * How to get from `from` to `to` as "up N levels, then into a/b/c", or null when they don't
 * share a root (different drive letters / shares). Windows paths compare case-insensitively.
 */
export function pathSteps(from: string, to: string, local: boolean): PathSteps | null {
  const a = crumbs(from, local);
  const b = crumbs(to, local);
  if (!a.length || !b.length) return null;
  const win = local && localSep(from) === "\\";
  const same = (x: string, y: string) => (win ? x.toLowerCase() === y.toLowerCase() : x === y);
  if (!same(a[0].path, b[0].path)) return null;
  let k = 1;
  while (k < a.length && k < b.length && same(a[k].label, b[k].label)) k++;
  return { ups: a.length - k, downs: b.slice(k).map((c) => c.label) };
}

/**
 * Applies steps to `base` on the other side. Names going to the local side are made safe the
 * same way downloads are; null when the steps can't be applied (above the root, unsafe name).
 */
export function applySteps(base: string, steps: PathSteps, toLocal: boolean): string | null {
  let p: string | null = base;
  for (let i = 0; i < steps.ups && p; i++) p = toLocal ? localParent(p) : posixParent(p);
  if (!p) return null;
  for (const name of steps.downs) {
    const n = toLocal ? safeLocalName(name) : name;
    if (!n) return null;
    p = toLocal ? localJoin(p, n) : posixJoin(p, n);
  }
  return p;
}

/** "drwxr-sr-x" → its 12 permission bits (0o2755); null when it isn't such a string. */
export function parseMode(perms: string): number | null {
  const p = perms.length === 10 ? perms.slice(1) : perms;
  if (!/^[r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-]$/.test(p)) return null;
  let m = 0;
  [0, 1, 2].forEach((g) => {
    const shift = (2 - g) * 3;
    if (p[g * 3] === "r") m |= 4 << shift;
    if (p[g * 3 + 1] === "w") m |= 2 << shift;
    const x = p[g * 3 + 2];
    if (x === "x" || x === "s" || x === "t") m |= 1 << shift;
    if (x === "s" || x === "S") m |= g === 0 ? 0o4000 : 0o2000;
    if (x === "t" || x === "T") m |= 0o1000;
  });
  return m;
}
