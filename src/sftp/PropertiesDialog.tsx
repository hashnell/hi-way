// Properties of remote files / folders (Alt+Enter, like WinSCP): owner, group, permissions
// (optionally recursive), total size, and checksums.

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  type ChecksumAlgorithm,
  type DirSize,
  type FileEntry,
  type IdName,
  type PropChange,
  sftpChecksum,
  sftpDirSize,
  sftpReadlink,
  sftpSetProps,
  sftpStat,
  sftpUsersGroups,
  transferCancel,
} from "../api";
import { Icon } from "../components/Icon";
import { Modal } from "../dialogs/Modal";
import { cls, copyText, errMsg, formatBytes, formatMtime, uuid } from "../lib/util";
import { openModal, showMenu, toast } from "../state/ui";
import { displayName, parseMode, posixParent } from "./paths";

export interface PropertiesTarget {
  sftpId: string;
  /** the items, as listed */
  entries: FileEntry[];
  /** the folder listing they come from: owner / group names seen there fill the pickers too */
  listing: FileEntry[];
  /** called after changes were applied (also partly): refresh the listing */
  onChanged: () => void;
}

export function openRemoteProperties(t: PropertiesTarget) {
  openModal((close) => <RemoteProperties {...t} close={close} />);
}

// ── permission bits ──

/** null: differs between the items, and stays as it is on each */
type Tri = boolean | null;
type Bits = Record<number, Tri>;

const CLASSES = [
  { label: "Owner", r: 0o400, w: 0o200, x: 0o100, special: 0o4000, specialLabel: "Set UID" },
  { label: "Group", r: 0o040, w: 0o020, x: 0o010, special: 0o2000, specialLabel: "Set GID" },
  { label: "Others", r: 0o004, w: 0o002, x: 0o001, special: 0o1000, specialLabel: "Sticky bit" },
];
const ALL_BITS = [0o4000, 0o2000, 0o1000, 0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001];

function bitsOf(modes: (number | null)[]): Bits {
  const b: Bits = {};
  for (const m of ALL_BITS) {
    const on = modes.map((x) => (x == null ? null : (x & m) !== 0));
    b[m] = on.every((v) => v === true) ? true : on.every((v) => v === false) ? false : null;
  }
  return b;
}

const octalOf = (b: Bits) =>
  ALL_BITS.some((m) => b[m] === null) ? "" : ALL_BITS.reduce((a, m) => (b[m] ? a | m : a), 0).toString(8).padStart(4, "0");

/** whether the octal field says what the boxes say ("755" = "0755"; empty = some are mixed) */
function octalMatches(text: string, b: Bits) {
  const t = text.trim();
  const want = octalOf(b);
  if (!t) return want === "";
  return /^[0-7]{3,4}$/.test(t) && want !== "" && parseInt(t, 8) === parseInt(want, 8);
}

// ── owner / group ──

const fmtId = (x: IdName) => `${x.name} [${x.id}]`;
const MAX_ID = 0xfffffffe; // 0xffffffff means "no change" to chown(2)

/** "name [id]", "id" or a known name → the id; "" → null (keep). */
function parseId(text: string, list: IdName[], what: string): { id: number | null; error?: string } {
  const t = text.trim();
  if (!t) return { id: null };
  const m = /^(?:.*?\s*\[)?(\d{1,10})\]?$/.exec(t);
  const id = m ? Number(m[1]) : list.find((x) => x.name === t)?.id;
  if (id === undefined) return { id: null, error: `Unknown ${what} “${t}”: pick one from the list or type its numeric ID` };
  if (id > MAX_ID) return { id: null, error: `${id} is not a valid ${what} ID` };
  return { id };
}

/** the names known for ids: the server's lists, plus pairs seen in listings */
function mergeNames(server: IdName[], seen: { id?: number | null; name?: string | null }[]): IdName[] {
  const byId = new Map(server.map((x) => [x.id, x]));
  for (const s of seen) {
    if (s.id == null || !s.name || s.name === String(s.id) || byId.has(s.id)) continue;
    byId.set(s.id, { id: s.id, name: s.name });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** the one id all items share, or null */
function common(values: (number | null | undefined)[]): number | null {
  const v = values[0];
  return v != null && values.every((x) => x === v) ? v : null;
}

// ── checksums ──

const ALGORITHMS: { id: ChecksumAlgorithm; label: string }[] = [
  { id: "md5", label: "MD5" },
  { id: "sha1", label: "SHA-1" },
  { id: "sha224", label: "SHA-224" },
  { id: "sha256", label: "SHA-256" },
  { id: "sha384", label: "SHA-384" },
  { id: "sha512", label: "SHA-512" },
];
let lastAlgorithm: ChecksumAlgorithm = "sha256";

interface SumRow {
  status: "waiting" | "running" | "done" | "error";
  hash?: string;
  method?: "server" | "sftp";
  error?: string;
}

// ── the dialog ──

interface Form {
  initialBits: Bits;
  bits: Bits;
  octal: string;
  initialUid: number | null;
  initialGid: number | null;
  owner: string;
  group: string;
}

type SizeCalc = { state: "idle" } | { state: "running"; now: DirSize } | { state: "done"; size: DirSize } | { state: "error"; error: string };

function RemoteProperties(p: PropertiesTarget & { close: () => void }) {
  const { sftpId, entries } = p;
  const paths = useMemo(() => entries.map((e) => e.path), [entries]);
  const single = entries.length === 1 ? entries[0] : null;
  const [tab, setTab] = useState<"common" | "checksum">("common");
  const [stats, setStats] = useState<FileEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [server, setServer] = useState<{ users: IdName[]; groups: IdName[] }>({ users: [], groups: [] });
  const [linkTarget, setLinkTarget] = useState<string | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [addX, setAddX] = useState(false);
  const [recursive, setRecursive] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [applying, setApplying] = useState<number | null>(null);
  const [size, setSize] = useState<SizeCalc>({ state: "idle" });
  const sizeOp = useRef<string | null>(null);

  // long operations still running are cancelled when the dialog goes away
  const ops = useRef(new Set<string>());
  useEffect(() => {
    const running = ops.current;
    return () => {
      for (const id of running) void transferCancel(id).catch(() => {});
      running.clear();
    };
  }, []);
  const startOp = () => {
    const id = uuid();
    ops.current.add(id);
    return id;
  };
  const endOp = (id: string) => ops.current.delete(id);

  useEffect(() => {
    let live = true;
    sftpStat(sftpId, paths)
      .then((s) => {
        if (!live) return;
        setStats(s);
        const bits = bitsOf(s.map((e) => parseMode(e.permissions)));
        const uid = common(s.map((e) => e.uid));
        const gid = common(s.map((e) => e.gid));
        const label = (id: number | null, name?: string | null) => (id == null ? "" : name && name !== String(id) ? `${name} [${id}]` : String(id));
        setForm({
          initialBits: bits,
          bits,
          octal: octalOf(bits),
          initialUid: uid,
          initialGid: gid,
          owner: label(uid, s[0]?.owner),
          group: label(gid, s[0]?.group),
        });
      })
      .catch((e) => live && setLoadError(errMsg(e)));
    sftpUsersGroups(sftpId)
      .then((u) => live && setServer(u))
      .catch(() => {});
    if (single?.isSymlink)
      sftpReadlink(sftpId, single.path)
        .then((t) => live && setLinkTarget(t))
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [sftpId, paths, single]);

  const items = stats ?? entries;
  const dirs = items.filter((e) => e.isDir).length;
  const files = items.length - dirs;
  const users = useMemo(
    () => mergeNames(server.users, [...p.listing, ...(stats ?? [])].map((e) => ({ id: e.uid, name: e.owner }))),
    [server.users, p.listing, stats],
  );
  const groups = useMemo(
    () => mergeNames(server.groups, [...p.listing, ...(stats ?? [])].map((e) => ({ id: e.gid, name: e.group }))),
    [server.groups, p.listing, stats],
  );

  // ── what OK would change ──
  const owner = form ? parseId(form.owner, users, "user") : { id: null };
  const group = form ? parseId(form.group, groups, "group") : { id: null };
  const octalBad = !!form && !octalMatches(form.octal, form.bits);
  const permsTouched = !!form && ALL_BITS.some((m) => form.bits[m] !== form.initialBits[m]);
  const deep = recursive && dirs > 0;
  const change: PropChange | null = (() => {
    if (!form) return null;
    let setMode = 0;
    let clearMode = 0;
    if (permsTouched)
      for (const m of ALL_BITS) {
        if (form.bits[m] === true) setMode |= m;
        else if (form.bits[m] === false) clearMode |= m;
      }
    // recursively, the owner / group shown are set on everything inside, even if the
    // selection already has them
    const uid = owner.id !== null && (deep || owner.id !== form.initialUid) ? owner.id : null;
    const gid = group.id !== null && (deep || group.id !== form.initialGid) ? group.id : null;
    const x = addX && dirs > 0;
    if (!permsTouched && uid === null && gid === null && !x) return null;
    return { setMode, clearMode, uid, gid, recursive: deep, addXToDirs: x };
  })();
  const invalid = owner.error ?? group.error ?? (octalBad ? "The octal value must be 3 or 4 digits 0–7" : null);

  /** form edits clear the error shown from the last OK */
  const edit = (f: Form) => {
    setForm(f);
    setFormError(null);
  };

  async function apply() {
    if (!form || applying !== null) return;
    if (invalid) return setFormError(invalid);
    if (!change) return p.close();
    const opId = startOp();
    setFormError(null);
    setApplying(0);
    try {
      const r = await sftpSetProps(sftpId, paths, change, opId, (n) => setApplying(n));
      if (r.failed) {
        const more = r.failed > r.errors.length ? `\n… and ${r.failed - r.errors.length} more` : "";
        toast.error(`Could not change ${r.failed} item${r.failed === 1 ? "" : "s"}`, r.errors.slice(0, 6).join("\n") + (r.errors.length > 6 ? "\n…" : more));
      }
      p.close();
    } catch (e) {
      if (errMsg(e) !== "CANCELLED") setFormError(errMsg(e));
      setApplying(null);
    } finally {
      endOp(opId);
      p.onChanged();
    }
  }

  async function calcSize() {
    const opId = startOp();
    sizeOp.current = opId;
    setSize({ state: "running", now: { bytes: 0, files: 0, dirs: 0, unreadable: 0 } });
    try {
      const s = await sftpDirSize(sftpId, paths, opId, (now) => setSize({ state: "running", now }));
      setSize({ state: "done", size: s });
    } catch (e) {
      setSize(errMsg(e) === "CANCELLED" ? { state: "idle" } : { state: "error", error: errMsg(e) });
    } finally {
      endOp(opId);
      if (sizeOp.current === opId) sizeOp.current = null;
    }
  }
  const stopSize = () => {
    if (sizeOp.current) void transferCancel(sizeOp.current).catch(() => {});
  };

  // ── permission editing ──
  const allowMixed = (m: number) => !!form && (items.length > 1 || deep || form.initialBits[m] === null);
  const setBits = (bits: Bits) => form && edit({ ...form, bits, octal: octalOf(bits) });
  const toggle = (m: number) => {
    if (!form) return;
    const v = form.bits[m];
    const next: Tri = v === null ? true : v ? false : allowMixed(m) ? null : true;
    setBits({ ...form.bits, [m]: next });
  };
  const setOctal = (text: string) => {
    if (!form) return;
    const t = text.trim();
    if (/^[0-7]{3,4}$/.test(t)) {
      const n = parseInt(t, 8);
      const bits: Bits = {};
      for (const m of ALL_BITS) bits[m] = (n & m) !== 0;
      edit({ ...form, bits, octal: text });
    } else edit({ ...form, octal: text });
  };

  const sizeText = (s: DirSize, more?: boolean) => (
    <>
      {formatBytes(s.bytes)}
      {s.bytes >= 1024 && <span className="muted"> ({s.bytes.toLocaleString()} bytes)</span>}
      <div className="muted props-sub">
        {s.files.toLocaleString()} file{s.files === 1 ? "" : "s"}, {s.dirs.toLocaleString()} folder{s.dirs === 1 ? "" : "s"}
        {more && "…"}
        {s.unreadable > 0 && <span className="props-warn"> · {s.unreadable.toLocaleString()} could not be read</span>}
      </div>
    </>
  );
  const fileBytes = items.reduce((a, e) => a + (e.isDir ? 0 : e.size), 0);

  const title = single ? `${displayName(single.name) || single.path} Properties` : `${entries.length} items Properties`;
  const busy = applying !== null;
  // an invalid entry enables OK too: pressing it says what is wrong
  const canOk = !!form && !busy && (!!change || !!invalid);

  return (
    <Modal
      title={title}
      onClose={p.close}
      width={500}
      className="props"
      footer={
        <>
          {busy && <span className="muted props-progress">Applying… {applying ? `${applying.toLocaleString()} items` : ""}</span>}
          <button className="btn" onClick={p.close}>
            {busy ? "Stop" : "Cancel"}
          </button>
          <button className="btn btn--primary" disabled={!canOk} onClick={() => void apply()}>
            OK
          </button>
        </>
      }
    >
      <div className="seg-tabs">
        {(["common", "checksum"] as const).map((k) => (
          <button key={k} type="button" className={cls("seg-tab", tab === k && "seg-tab--on")} onClick={() => setTab(k)}>
            {k === "common" ? "Common" : "Checksum"}
          </button>
        ))}
      </div>

      <div className="props-head">
        <Icon name={single ? (items[0].isDir ? "folder" : "file") : "files"} size={30} className={single && items[0].isDir ? "ic-dir" : "ic-file"} />
        <div className="props-head__name">
          {single ? (
            displayName(single.name) || single.path
          ) : (
            <>
              {files.toLocaleString()} file{files === 1 ? "" : "s"}, {dirs.toLocaleString()} folder{dirs === 1 ? "" : "s"}
            </>
          )}
        </div>
      </div>

      {tab === "common" ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void apply();
          }}
        >
          <div className="props-grid">
            <span className="props-label">Location:</span>
            <span className="mono props-value">{posixParent(entries[0].path) ?? "/"}</span>
            <span className="props-label">Size:</span>
            <div className="props-size">
              <div className="props-value">
                {dirs === 0 ? (
                  sizeText({ bytes: fileBytes, files, dirs: 0, unreadable: 0 })
                ) : size.state === "running" ? (
                  sizeText(size.now, true)
                ) : size.state === "done" ? (
                  sizeText(size.size)
                ) : size.state === "error" ? (
                  <span className="props-warn">{size.error}</span>
                ) : (
                  <span className="muted">Unknown</span>
                )}
              </div>
              {dirs > 0 &&
                (size.state === "running" ? (
                  <button type="button" className="btn btn--sm" onClick={stopSize}>
                    Stop
                  </button>
                ) : (
                  <button type="button" className="btn btn--sm" onClick={() => void calcSize()}>
                    {size.state === "idle" ? "Calculate" : "Recalculate"}
                  </button>
                ))}
            </div>
            {single && stats && !items[0].isDir && items[0].mtime != null && (
              <>
                <span className="props-label">Modified:</span>
                <span className="props-value">{formatMtime(items[0].mtime)}</span>
              </>
            )}
            {single?.isSymlink && (
              <>
                <span className="props-label">Links to:</span>
                <span className="mono props-value">{linkTarget ?? "…"}</span>
              </>
            )}
          </div>

          <div className="props-sep" />

          {loadError ? (
            <div className="form-error">Could not read the properties: {loadError}</div>
          ) : !form ? (
            <div className="muted props-loading">Reading properties…</div>
          ) : (
            <fieldset className="props-fields" disabled={busy}>
              <div className="props-grid">
                <span className="props-label">Owner:</span>
                <IdCombo value={form.owner} onChange={(owner) => edit({ ...form, owner })} options={users} placeholder={form.initialUid == null ? "(various — unchanged)" : ""} />
                <span className="props-label">Group:</span>
                <IdCombo value={form.group} onChange={(group) => edit({ ...form, group })} options={groups} placeholder={form.initialGid == null ? "(various — unchanged)" : ""} />
              </div>

              <div className="props-sep" />

              <div className="props-perms">
                <span className="props-label">Permissions:</span>
                <div className="props-perms__grid">
                  {CLASSES.map((c) => (
                    <PermRow key={c.label} c={c} bits={form.bits} toggle={toggle} />
                  ))}
                  <span className="props-perms__class">Octal:</span>
                  <input
                    className={cls("input input--sm mono props-octal", octalBad && "input--err")}
                    value={form.octal}
                    placeholder={octalOf(form.bits) === "" ? "mixed" : ""}
                    onChange={(e) => setOctal(e.target.value)}
                    maxLength={4}
                    spellCheck={false}
                    aria-label="Octal permissions"
                  />
                </div>
              </div>
              {dirs > 0 && (
                <label className="check props-addx">
                  <input type="checkbox" checked={addX} onChange={(e) => (setAddX(e.target.checked), setFormError(null))} />
                  Add X to directories
                  <span className="muted">(where they are readable)</span>
                </label>
              )}

              {dirs > 0 && (
                <>
                  <div className="props-sep" />
                  <label className="check">
                    <input type="checkbox" checked={recursive} onChange={(e) => (setRecursive(e.target.checked), setFormError(null))} />
                    Set owner, group and permissions recursively
                  </label>
                  {recursive && (
                    <div className="hint">
                      The owner and group are set on everything inside, the permissions only if you changed them. A box in the mixed state (–) keeps
                      that permission as it is on each item. Symlinks inside are not followed.
                    </div>
                  )}
                </>
              )}
              {formError && <div className="form-error">{formError}</div>}
            </fieldset>
          )}
          {/* lets Enter in a field submit */}
          <button type="submit" hidden />
        </form>
      ) : (
        <ChecksumTab sftpId={sftpId} files={items.filter((e) => !e.isDir)} skipped={dirs} ready={!!stats} startOp={startOp} endOp={endOp} />
      )}
    </Modal>
  );
}

function PermRow(props: { c: (typeof CLASSES)[number]; bits: Bits; toggle: (m: number) => void }) {
  const { c, bits, toggle } = props;
  return (
    <>
      <span className="props-perms__class">{c.label}</span>
      <TriBox label="R" v={bits[c.r]} onClick={() => toggle(c.r)} title={`${c.label}: read`} />
      <TriBox label="W" v={bits[c.w]} onClick={() => toggle(c.w)} title={`${c.label}: write`} />
      <TriBox label="X" v={bits[c.x]} onClick={() => toggle(c.x)} title={`${c.label}: execute (folders: enter)`} />
      <TriBox label={c.specialLabel} v={bits[c.special]} onClick={() => toggle(c.special)} />
    </>
  );
}

function TriBox(props: { label: string; v: Tri; onClick: () => void; title?: string }) {
  return (
    <label className="props-tri" title={props.v === null ? "Mixed: left as it is on each item" : props.title}>
      <input
        type="checkbox"
        checked={props.v === true}
        ref={(el) => {
          if (el) el.indeterminate = props.v === null;
        }}
        onChange={props.onClick}
      />
      {props.label}
    </label>
  );
}

/** A text field with a ▾ list of known names ("name [id]"); a name or numeric ID can be typed. */
function IdCombo(props: { value: string; onChange: (v: string) => void; options: IdName[]; placeholder?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const open = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const items = props.options.length
      ? props.options.map((o) => ({
          label: fmtId(o),
          checked: props.value.trim() === fmtId(o),
          onClick: () => {
            props.onChange(fmtId(o));
            requestAnimationFrame(() => ref.current?.focus());
          },
        }))
      : [{ label: "No names known: type a name or numeric ID", disabled: true }];
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, items);
  };
  return (
    <div className="combo">
      <input
        ref={ref}
        className="input input--sm"
        value={props.value}
        placeholder={props.placeholder}
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && e.altKey) {
            e.preventDefault();
            open();
          }
        }}
        spellCheck={false}
      />
      <button type="button" className="icon-btn combo__btn" onClick={open} title="Choose (Alt+Down)" aria-label="Choose">
        <Icon name="chevronDown" size={14} />
      </button>
    </div>
  );
}

function ChecksumTab(props: {
  sftpId: string;
  files: FileEntry[];
  skipped: number;
  ready: boolean;
  startOp: () => string;
  endOp: (id: string) => void;
}) {
  const { sftpId, files } = props;
  const [alg, setAlg] = useState<ChecksumAlgorithm>(lastAlgorithm);
  const [rows, setRows] = useState<Record<string, SumRow>>({});
  const [running, setRunning] = useState(false);
  const run = useRef({ seq: 0, op: null as string | null });

  const stop = () => {
    run.current.seq++;
    if (run.current.op) void transferCancel(run.current.op).catch(() => {});
    setRunning(false);
  };
  // a run belongs to the tab: leaving it (or the dialog) stops it
  useEffect(() => () => stop(), []); // eslint-disable-line react-hooks/exhaustive-deps

  async function calculate(algorithm: ChecksumAlgorithm) {
    stop();
    const my = ++run.current.seq;
    setRunning(true);
    setRows(Object.fromEntries(files.map((f) => [f.path, { status: "waiting" } as SumRow])));
    for (const f of files) {
      if (my !== run.current.seq) return;
      setRows((r) => ({ ...r, [f.path]: { status: "running" } }));
      const op = props.startOp();
      run.current.op = op;
      try {
        const c = await sftpChecksum(sftpId, f.path, algorithm, op);
        if (my !== run.current.seq) return;
        setRows((r) => ({ ...r, [f.path]: { status: "done", hash: c.hash, method: c.method } }));
      } catch (e) {
        if (my !== run.current.seq) return;
        setRows((r) => ({ ...r, [f.path]: { status: "error", error: errMsg(e) } }));
      } finally {
        props.endOp(op);
        if (run.current.op === op) run.current.op = null;
      }
    }
    if (my === run.current.seq) setRunning(false);
  }

  const done = files.filter((f) => rows[f.path]?.status === "done");
  const copy = (text: string, what: string) =>
    void copyText(text).then((ok) => (ok ? toast.success(`${what} copied`) : toast.error("Clipboard unavailable")));
  const label = ALGORITHMS.find((a) => a.id === alg)?.label ?? alg;

  let body: ReactNode;
  if (!props.ready) body = <div className="muted props-loading">Reading properties…</div>;
  else if (!files.length) body = <div className="muted props-loading">Checksums are calculated for files: select one or more files.</div>;
  else
    body = (
      <div className="sums">
        {files.map((f) => {
          const r = rows[f.path];
          return (
            <div key={f.path} className="sums__row">
              <div className="sums__name" title={f.path}>
                {displayName(f.name)}
              </div>
              <div className="sums__value">
                {!r ? (
                  <span className="muted">—</span>
                ) : r.status === "waiting" ? (
                  <span className="muted">Waiting…</span>
                ) : r.status === "running" ? (
                  <span className="muted">
                    <span className="spinner" /> Calculating…
                  </span>
                ) : r.status === "error" ? (
                  <span className="props-warn">{r.error}</span>
                ) : (
                  <>
                    <code className="sums__hash">{r.hash}</code>
                    <span className="muted sums__how">{r.method === "server" ? "computed on the server" : "read over SFTP, computed here"}</span>
                  </>
                )}
              </div>
              <button
                type="button"
                className="icon-btn"
                disabled={r?.status !== "done"}
                onClick={() => r?.hash && copy(r.hash, `${label} of ${f.name}`)}
                title="Copy"
                aria-label="Copy checksum"
              >
                <Icon name="copy" size={13} />
              </button>
            </div>
          );
        })}
      </div>
    );

  return (
    <div>
      <div className="sums-bar">
        <label className="props-label" htmlFor="sum-alg">
          Algorithm:
        </label>
        <select
          id="sum-alg"
          className="input input--sm"
          value={alg}
          onChange={(e) => {
            const a = e.target.value as ChecksumAlgorithm;
            lastAlgorithm = a;
            setAlg(a);
            stop();
            setRows({});
          }}
        >
          {ALGORITHMS.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
        {running ? (
          <button type="button" className="btn btn--sm" onClick={stop}>
            Stop
          </button>
        ) : (
          <button type="button" className="btn btn--sm btn--primary" disabled={!props.ready || !files.length} onClick={() => void calculate(alg)}>
            Calculate
          </button>
        )}
        {done.length > 1 && !running && (
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => copy(done.map((f) => `${rows[f.path].hash}  ${f.name}`).join("\n") + "\n", `${done.length} checksums`)}
            title="Copy all, one “checksum  name” line each (the format sha256sum -c reads)"
          >
            Copy all
          </button>
        )}
      </div>
      {body}
      {props.skipped > 0 && files.length > 0 && (
        <div className="hint">
          {props.skipped} folder{props.skipped === 1 ? " is" : "s are"} skipped.
        </div>
      )}
      <div className="hint">The server's own tool is used when it can run commands; otherwise the file is read over SFTP and hashed here.</div>
    </div>
  );
}
