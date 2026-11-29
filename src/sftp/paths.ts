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

/** "drwxr-xr-x" → "755" (also handles setuid/sticky letters). */
export function permsToOctal(perms: string): string {
  const p = perms.length === 10 ? perms.slice(1) : perms;
  if (p.length !== 9) return "644";
  let special = 0;
  const digits = [0, 1, 2].map((g) => {
    const s = p.slice(g * 3, g * 3 + 3);
    let v = 0;
    if (s[0] === "r") v += 4;
    if (s[1] === "w") v += 2;
    const x = s[2];
    if (x === "x" || x === "s" || x === "t") v += 1;
    if (x === "s" || x === "S") special |= g === 0 ? 4 : 2;
    if (x === "t" || x === "T") special |= 1;
    return v;
  });
  return (special ? String(special) : "") + digits.join("");
}
