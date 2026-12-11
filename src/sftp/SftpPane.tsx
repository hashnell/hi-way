import { useCallback, useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  editTempCleanup,
  editTempFile,
  localMtime,
  openInEditor,
  type FileEntry,
  localDrives,
  localHome,
  localDeletePermanent,
  localList,
  localMkdir,
  localRemove,
  localRename,
  sftpClose,
  sftpHome,
  sftpList,
  sftpMkdir,
  sftpOpen,
  sftpRemove,
  sftpRename,
} from "../api";
import { type BookmarkContext, bookmarkMenuItems, openBookmarkManager, registerBookmarkTarget } from "../dialogs/BookmarkDialogs";
import { confirmDialog, promptDialog } from "../dialogs/Modal";
import { Icon } from "../components/Icon";
import { cls, copyText, errMsg, formatBytes, isTauri } from "../lib/util";
import { useApp } from "../state/app";
import type { Bookmark } from "../state/bookmarks";
import { type MenuItem, anyModalOpen, showMenu, toast } from "../state/ui";
import { FileList, type FilesDragData } from "./FileList";
import { applySteps, baseName, crumbs, localJoin, localParent, pathSteps, posixJoin, posixParent, safeLocalName } from "./paths";
import { openRemoteProperties } from "./PropertiesDialog";
import { TransferPanel } from "./TransferPanel";
import { cancelAllForPane, enqueueTransfer } from "./transfers";
import { useBrowser } from "./useBrowser";

export function SftpPane({
  paneId,
  connId,
  gen,
  focused,
  visible,
}: {
  paneId: string;
  connId: string;
  gen: number;
  focused: boolean;
  visible: boolean;
}) {
  const [sftpId, setSftpId] = useState<string | null>(null);
  const [remoteHome, setRemoteHome] = useState<string>("/");
  const [localHomeDir, setLocalHomeDir] = useState<string>("");
  const [drives, setDrives] = useState<string[]>([]);
  const [openError, setOpenError] = useState<string | null>(null);
  const conn = useApp((s) => s.connections[connId]);

  const remoteLister = useCallback((p: string) => (sftpId ? sftpList(sftpId, p) : Promise.reject("SFTP not ready")), [sftpId]);
  const local = useBrowser(localList);
  const remote = useBrowser(sftpId ? remoteLister : null);

  // refs with the latest state for async callbacks
  const localRef = useRef(local);
  localRef.current = local;
  const remoteRef = useRef(remote);
  remoteRef.current = remote;

  // Becoming the active pane (opened, clicked, Alt+arrows, the pane before it closed, its tab
  // shown) puts the keyboard in a file list: the side last used here, the local one at first.
  const rootRef = useRef<HTMLDivElement>(null);
  const lastSide = useRef<"local" | "remote">("local");
  useEffect(() => {
    if (!focused || !visible) return;
    const t = setTimeout(() => {
      const root = rootRef.current;
      if (!root || root.contains(document.activeElement) || anyModalOpen()) return;
      root.querySelector<HTMLElement>(`[data-side="${lastSide.current}"] .fl-body`)?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(t);
  }, [focused, visible]);

  // local side init
  useEffect(() => {
    localHome()
      .then((h) => {
        setLocalHomeDir(h);
        void localRef.current.navigate(h);
      })
      .catch((e) => local.setError(`Local file access unavailable: ${errMsg(e)}`));
    localDrives()
      .then(setDrives)
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // remote side: open an SFTP subsystem for this connection (re-opened after reconnect)
  useEffect(() => {
    let cancelled = false;
    let opened: string | null = null;
    setSftpId(null);
    setOpenError(null);
    remoteRef.current.reset();
    sftpOpen(connId)
      .then((id) => {
        if (cancelled) {
          sftpClose(id).catch(() => {});
          return;
        }
        opened = id;
        setSftpId(id);
      })
      .catch((e) => !cancelled && setOpenError(errMsg(e)));
    return () => {
      cancelled = true;
      if (opened) {
        cancelAllForPane(paneId);
        sftpClose(opened).catch(() => {});
      }
    };
  }, [connId, gen, paneId]);

  // once the remote lister is ready, go home
  useEffect(() => {
    if (!sftpId) return;
    sftpHome(sftpId)
      .then((h) => {
        setRemoteHome(h || "/");
        void remote.navigate(h || "/");
      })
      .catch(() => void remote.navigate("/"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sftpId, remote.navigate]);

  // OS file drops (Tauri native drag & drop) onto the remote list → upload
  useEffect(() => {
    if (!isTauri()) return;
    let un: (() => void) | null = null;
    let disposed = false;
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((ev) => {
          if (ev.payload.type !== "drop") return;
          const ratio = window.devicePixelRatio || 1;
          const x = ev.payload.position.x / ratio;
          const y = ev.payload.position.y / ratio;
          const el = document.elementFromPoint(x, y)?.closest(`[data-sftp-remote="${paneId}"]`);
          if (!el) return;
          const entries: FileEntry[] = ev.payload.paths.map((p) => ({
            name: baseName(p),
            path: p,
            isDir: false,
            isSymlink: false,
            size: 0,
            mtime: null,
            permissions: "",
          }));
          upload(entries, remoteRef.current.path);
        }),
      )
      .then((u) => {
        if (disposed) u();
        else un = u;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      un?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, sftpId]);

  const live = conn?.status === "connected";

  // ── transfers ──

  async function confirmOverwrite(names: string[], existing: FileEntry[], destLabel: string) {
    const clash = names.filter((n) => existing.some((e) => e.name === n));
    if (!clash.length) return true;
    return confirmDialog({
      title: "Overwrite files?",
      message: (
        <>
          {clash.length === 1 ? (
            <>
              <code>{clash[0]}</code> already exists in {destLabel}.
            </>
          ) : (
            <>
              {clash.length} items already exist in {destLabel}: <code>{clash.slice(0, 5).join(", ")}</code>
              {clash.length > 5 ? "…" : ""}
            </>
          )}{" "}
          Overwrite?
        </>
      ),
      confirmLabel: "Overwrite",
      danger: true,
    });
  }

  /** Asks before a move: the originals are deleted once each copy has finished. */
  function confirmMove(entries: FileEntry[], dir: "up" | "down") {
    const what = entries.length === 1 ? <code>{entries[0].name}</code> : <>{entries.length} items</>;
    const hasDir = entries.some((e) => e.isDir);
    return confirmDialog({
      title: dir === "down" ? "Move to local folder?" : "Move to server?",
      message:
        dir === "down" ? (
          <>
            Download {what}, then <strong>permanently delete</strong> {entries.length === 1 ? "it" : "them"} from the server once each download
            has succeeded. This cannot be undone.
            {hasDir && <> Symlinked folders inside a folder are not downloaded, but are deleted with it.</>}
          </>
        ) : (
          <>
            Upload {what}, then <strong>permanently delete</strong> the local {entries.length === 1 ? "copy" : "copies"} (not to the Recycle
            Bin) once each upload has succeeded. This cannot be undone.
            {hasDir && <> Symlinked folders inside a folder are not uploaded, but are deleted with it.</>}
          </>
        ),
      confirmLabel: "Move",
      danger: true,
    });
  }

  async function download(entries: FileEntry[], destDir?: string, move = false) {
    const sid = sftpId;
    const dir = destDir ?? localRef.current.path;
    if (!sid || !dir || !entries.length) return;
    if (move && !(await confirmMove(entries, "down"))) return;
    // Remote names come from the server: never let one become a path (..\, C:\, \\host\…).
    const items: { e: FileEntry; local: string }[] = [];
    for (const e of entries) {
      const local = safeLocalName(e.name);
      if (local == null) toast.error("Download refused", `The server sent an unsafe file name: ${JSON.stringify(e.name)}`);
      else items.push({ e, local });
    }
    if (!items.length) return;
    const existing = dir === localRef.current.path ? localRef.current.entries : [];
    if (!(await confirmOverwrite(items.map((i) => i.local), existing, "the local folder"))) return;
    for (const { e, local } of items) {
      enqueueTransfer(
        { paneId, sftpId: sid, dir: "down", name: e.name, src: e.path, dst: localJoin(dir, local) },
        () => {
          if (localRef.current.path === dir) void localRef.current.refresh();
          if (!move) return;
          sftpRemove(sid, e.path, e.isDir)
            .catch((err) => toast.error(`Downloaded ${e.name}, but could not delete it from the server`, err))
            .finally(() => void remoteRef.current.refresh());
        },
      );
    }
  }

  async function upload(entries: FileEntry[], destDir?: string, move = false) {
    const sid = sftpId;
    const dir = destDir ?? remoteRef.current.path;
    if (!sid || !dir || !entries.length) {
      if (!sid) toast.warn("SFTP is not connected");
      return;
    }
    if (move && !(await confirmMove(entries, "up"))) return;
    const existing = dir === remoteRef.current.path ? remoteRef.current.entries : [];
    if (!(await confirmOverwrite(entries.map((e) => e.name), existing, "the remote folder"))) return;
    for (const e of entries) {
      enqueueTransfer(
        { paneId, sftpId: sid, dir: "up", name: e.name, src: e.path, dst: posixJoin(dir, e.name) },
        () => {
          if (remoteRef.current.path === dir) void remoteRef.current.refresh();
          if (!move) return;
          localDeletePermanent(e.path)
            .catch((err) => toast.error(`Uploaded ${e.name}, but could not delete the local copy`, err))
            .finally(() => void localRef.current.refresh());
        },
      );
    }
  }

  const onDropFiles = (data: FilesDragData, destDir: string) => {
    if (data.side === "remote") void download(data.entries, destDir);
    else void upload(data.entries, destDir);
  };

  // ── open in Notepad (double-click / Enter) ──
  // Local files open directly. Remote files are downloaded to a private temp folder and
  // opened; every save is uploaded back (like WinSCP's edit). Temp copies are removed when
  // the pane closes.

  interface EditSession {
    name: string;
    remote: string;
    local: string;
    mtime: number | null;
    busy: boolean;
  }
  const edits = useRef(new Map<string, EditSession>());
  const sftpIdRef = useRef(sftpId);
  sftpIdRef.current = sftpId;
  const BIG = 20 * 1024 * 1024;

  async function confirmBig(e: FileEntry) {
    if (e.size <= BIG) return true;
    return confirmDialog({
      title: "Open a large file?",
      message: (
        <>
          <code>{e.name}</code> is {formatBytes(e.size)}. Notepad may be slow with files this big. Open it anyway?
        </>
      ),
      confirmLabel: "Open",
    });
  }

  async function editLocal(e: FileEntry) {
    if (!(await confirmBig(e))) return;
    openInEditor(e.path).catch((err) => toast.error(`Could not open ${e.name}`, err));
  }

  async function editRemote(e: FileEntry) {
    const sid = sftpId;
    if (!sid) return toast.warn("SFTP is not connected");
    const open = edits.current.get(e.path);
    if (open) {
      openInEditor(open.local).catch((err) => toast.error(`Could not open ${e.name}`, err));
      return;
    }
    if (!(await confirmBig(e))) return;
    let local: string;
    try {
      local = await editTempFile(e.name);
    } catch (err) {
      return toast.error(`Could not open ${e.name}`, err);
    }
    const ed: EditSession = { name: e.name, remote: e.path, local, mtime: null, busy: true };
    edits.current.set(e.path, ed);
    enqueueTransfer(
      { paneId, sftpId: sid, dir: "down", name: e.name, src: e.path, dst: local },
      () => {
        void localMtime(local).then((m) => {
          ed.mtime = m;
          ed.busy = false;
          return openInEditor(local)
            .then(() => toast.info(`Editing ${e.name} in Notepad`, "Each save is uploaded back to the server."))
            .catch((err) => toast.error(`Could not open ${e.name}`, err));
        });
      },
      () => {
        edits.current.delete(e.path);
        void editTempCleanup(local).catch(() => {});
      },
    );
  }

  // watch the temp copies; upload each save back to the server
  useEffect(() => {
    const timer = window.setInterval(() => {
      for (const ed of edits.current.values()) {
        if (ed.busy) continue;
        const sid = sftpIdRef.current;
        if (!sid) continue; // reconnecting: catch up once SFTP is back
        void localMtime(ed.local).then((m) => {
          if (m == null || m === ed.mtime || ed.busy) return;
          ed.busy = true;
          enqueueTransfer(
            { paneId, sftpId: sid, dir: "up", name: ed.name, src: ed.local, dst: ed.remote },
            () => {
              ed.mtime = m;
              ed.busy = false;
              toast.success(`Saved ${ed.name} to the server`);
              if (posixParent(ed.remote) === remoteRef.current.path) void remoteRef.current.refresh();
            },
            () => {
              ed.mtime = m; // don't retry until the next save
              ed.busy = false;
            },
          );
        });
      }
    }, 1500);
    const list = edits.current;
    return () => {
      window.clearInterval(timer);
      for (const ed of list.values()) void editTempCleanup(ed.local).catch(() => {});
      list.clear();
    };
  }, [paneId]);

  // ── remote file operations ──

  async function remoteRename(e: FileEntry) {
    if (!sftpId) return;
    const name = await promptDialog({
      title: "Rename",
      label: "New name",
      initial: e.name,
      validate: (v) => (!v.trim() ? "Name required" : v.includes("/") ? "Name must not contain /" : null),
    });
    if (name == null || name === e.name) return;
    try {
      await sftpRename(sftpId, e.path, posixJoin(posixParent(e.path) ?? "/", name.trim()));
      void remote.refresh();
    } catch (err) {
      toast.error("Rename failed", err);
    }
  }

  async function remoteDelete(sel: FileEntry[]) {
    if (!sftpId || !sel.length) return;
    const dirs = sel.filter((e) => e.isDir).length;
    const ok = await confirmDialog({
      title: "Delete from server?",
      message: (
        <>
          Permanently delete{" "}
          {sel.length === 1 ? <code>{sel[0].name}</code> : `${sel.length} items`}
          {dirs > 0 && <> (including everything inside {dirs === 1 && sel.length === 1 ? "this folder" : `${dirs} folder${dirs > 1 ? "s" : ""}`})</>}
          ? This cannot be undone.
        </>
      ),
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    for (const e of sel) {
      try {
        await sftpRemove(sftpId, e.path, e.isDir);
      } catch (err) {
        toast.error(`Could not delete ${e.name}`, err);
      }
    }
    void remote.refresh();
  }

  async function remoteMkdir() {
    if (!sftpId || !remote.path) return;
    const name = await promptDialog({
      title: "New folder",
      label: "Folder name",
      validate: (v) => (!v.trim() ? "Name required" : v.includes("/") ? "Name must not contain /" : null),
    });
    if (!name) return;
    try {
      await sftpMkdir(sftpId, posixJoin(remote.path, name.trim()));
      void remote.refresh();
    } catch (err) {
      toast.error("Could not create folder", err);
    }
  }

  /** Properties (Alt+Enter): owner, group, permissions, size, checksums. Nothing selected: the folder shown. */
  function remoteProperties(sel: FileEntry[]) {
    if (!sftpId) return void toast.warn("SFTP is not connected");
    const dir = remoteRef.current.path;
    const entries: FileEntry[] = sel.length
      ? sel
      : dir
        ? [{ name: baseName(dir) || "/", path: dir, isDir: true, isSymlink: false, size: 0, mtime: null, permissions: "" }]
        : [];
    if (!entries.length) return;
    openRemoteProperties({
      sftpId,
      entries,
      listing: remoteRef.current.entries,
      onChanged: () => void remoteRef.current.refresh(),
    });
  }

  const copyPaths = (sel: FileEntry[], dir: string) => {
    const text = sel.length ? sel.map((e) => e.path).join("\n") : dir;
    void copyText(text).then((ok) => (ok ? toast.success("Path copied") : toast.error("Clipboard unavailable")));
  };

  const remoteMenu = (sel: FileEntry[]): MenuItem[] => [
    { label: "Edit in Notepad", shortcut: "Enter", disabled: sel.length !== 1 || sel[0].isDir, onClick: () => void editRemote(sel[0]) },
    { label: sel.length > 1 ? `Download ${sel.length} items` : "Download", shortcut: "F5", disabled: !sel.length || !local.path, onClick: () => void download(sel) },
    { label: "Move to local folder…", shortcut: "F6", disabled: !sel.length || !local.path, onClick: () => void download(sel, undefined, true) },
    { separator: true },
    { label: "Rename…", shortcut: "F2", disabled: sel.length !== 1, onClick: () => void remoteRename(sel[0]) },
    { label: "Delete…", shortcut: "Del", danger: true, disabled: !sel.length, onClick: () => void remoteDelete(sel) },
    { separator: true },
    { label: "New folder…", disabled: !remote.path, onClick: () => void remoteMkdir() },
    { label: sel.length ? "Copy path" : "Copy current path", onClick: () => copyPaths(sel, remote.path) },
    { label: "Refresh", shortcut: "Ctrl+R", onClick: () => void remote.refresh() },
    { separator: true },
    { label: "Properties…", shortcut: "Alt+Enter", disabled: !sftpId || !remote.path, onClick: () => remoteProperties(sel) },
  ];

  // ── local file operations ──

  const validName = (v: string) =>
    !v.trim() ? "Name required" : /[\\/]/.test(v) ? "Name must not contain \\ or /" : null;

  async function localRenameEntry(e: FileEntry) {
    const name = await promptDialog({ title: "Rename", label: "New name", initial: e.name, validate: validName });
    if (name == null || name.trim() === e.name) return;
    const parent = localParent(e.path) ?? local.path;
    try {
      await localRename(e.path, localJoin(parent, name.trim()));
    } catch (err) {
      toast.error("Rename failed", err);
    }
    void local.refresh();
  }

  async function localDelete(sel: FileEntry[]) {
    if (!sel.length) return;
    const ok = await confirmDialog({
      title: "Move to Recycle Bin?",
      message:
        sel.length === 1 ? (
          <>
            Move <code>{sel[0].name}</code> to the Recycle Bin?
          </>
        ) : (
          <>Move {sel.length} items to the Recycle Bin?</>
        ),
      confirmLabel: "Move to Recycle Bin",
      danger: true,
    });
    if (!ok) return;
    try {
      await localRemove(sel.map((e) => e.path));
    } catch (err) {
      toast.error("Could not move to the Recycle Bin", err);
    }
    void local.refresh();
  }

  async function localNewFolder() {
    if (!local.path) return;
    const name = await promptDialog({ title: "New folder", label: "Folder name", validate: validName });
    if (!name) return;
    try {
      await localMkdir(localJoin(local.path, name.trim()));
    } catch (err) {
      toast.error("Could not create folder", err);
    }
    void local.refresh();
  }

  const localMenu = (sel: FileEntry[]): MenuItem[] => [
    { label: "Edit in Notepad", shortcut: "Enter", disabled: sel.length !== 1 || sel[0].isDir, onClick: () => void editLocal(sel[0]) },
    { label: sel.length > 1 ? `Upload ${sel.length} items` : "Upload", shortcut: "F5", disabled: !sel.length || !sftpId, onClick: () => void upload(sel) },
    { label: "Move to server…", shortcut: "F6", disabled: !sel.length || !sftpId, onClick: () => void upload(sel, undefined, true) },
    { separator: true },
    { label: "Rename…", shortcut: "F2", disabled: sel.length !== 1, onClick: () => void localRenameEntry(sel[0]) },
    { label: "Move to Recycle Bin…", shortcut: "Del", danger: true, disabled: !sel.length, onClick: () => void localDelete(sel) },
    { separator: true },
    { label: "New folder…", disabled: !local.path, onClick: () => void localNewFolder() },
    { label: sel.length ? "Copy path" : "Copy current path", onClick: () => copyPaths(sel, local.path) },
    {
      label: "Show in file manager",
      disabled: sel.length > 1,
      onClick: () => revealItemInDir(sel[0]?.path ?? local.path).catch((e) => toast.error("Could not open file manager", e)),
    },
    { label: "Refresh", shortcut: "Ctrl+R", onClick: () => void local.refresh() },
  ];

  // ── synchronized browsing (WinSCP Ctrl+Shift+B) ──
  // While on, a folder change on one side is repeated on the other side as the same relative
  // step (into "foo" / up / …). A missing folder can be created; declining turns sync off.

  type Side = "local" | "remote";
  const [syncOn, setSyncOn] = useState(false);
  const sync = useRef({
    on: false,
    /** the last pair of folders known to correspond; every step is mapped from this pair */
    anchor: { local: "", remote: "" } as Record<Side, string>,
    /** a path change we caused ourselves (sync or bookmark): don't mirror it back */
    ignore: { local: null, remote: null } as Record<Side, string | null>,
    seq: 0,
  });

  const stopSync = (reason?: string) => {
    const st = sync.current;
    if (!st.on) return;
    st.on = false;
    st.seq++;
    setSyncOn(false);
    toast.info("Synchronized browsing is off", reason);
  };

  const toggleSync = () => {
    const st = sync.current;
    if (st.on) return stopSync();
    if (!localRef.current.path || !remoteRef.current.path || !sftpId) {
      toast.warn("Open a folder on both sides first");
      return;
    }
    st.on = true;
    st.anchor = { local: localRef.current.path, remote: remoteRef.current.path };
    setSyncOn(true);
    toast.success("Synchronized browsing is on", "Changing folder on one side changes the other side too.");
  };

  /** Navigates `side` to `path`, marking it as ours so it isn't mirrored back. */
  async function navigateQuietly(side: Side, path: string) {
    const st = sync.current;
    const b = side === "local" ? localRef.current : remoteRef.current;
    if (b.path === path) return true;
    st.ignore[side] = path;
    const ok = await b.navigate(path);
    if (!ok && st.ignore[side] === path) st.ignore[side] = null;
    return ok;
  }

  async function remoteMkdirP(path: string) {
    const sid = sftpId;
    if (!sid) throw "SFTP is not connected";
    const parts = crumbs(path, false).slice(1);
    for (let i = 0; i < parts.length; i++) {
      try {
        await sftpMkdir(sid, parts[i].path);
      } catch (e) {
        if (i === parts.length - 1) throw e; // parents may already exist
      }
    }
  }

  async function mirror(from: Side, next: string) {
    const st = sync.current;
    const my = ++st.seq;
    const to: Side = from === "local" ? "remote" : "local";
    const toLocal = to === "local";
    // map from the anchor pair, not from the previous step: a step still waiting (or
    // abandoned) when the user clicks on can't leave the two sides out of step
    const steps = pathSteps(st.anchor[from], next, from === "local");
    const target = steps && st.anchor[to] ? applySteps(st.anchor[to], steps, toLocal) : null;
    if (!target) return stopSync(`Can't follow ${next} on the ${toLocal ? "local" : "remote"} side.`);
    const setAnchor = () => {
      st.anchor = { [from]: next, [to]: target } as Record<Side, string>;
    };
    if (target === (toLocal ? localRef.current : remoteRef.current).path) return setAnchor();
    if (!toLocal && !sftpId) return stopSync("SFTP is not connected.");

    let exists = true;
    let why = "";
    try {
      await (toLocal ? localList(target) : sftpList(sftpId!, target));
    } catch (e) {
      exists = false;
      why = errMsg(e);
    }
    if (my !== st.seq || !st.on) return;
    if (!exists) {
      const create = await confirmDialog({
        title: "Folder not found",
        message: (
          <>
            <code>{target}</code> doesn't exist {toLocal ? "on this PC" : "on the server"}
            {why && <span className="muted"> ({why})</span>}. Create it and keep browsing in sync?
            <div className="hint">Choosing “Stop syncing” turns synchronized browsing off.</div>
          </>
        ),
        confirmLabel: "Create folder",
        cancelLabel: "Stop syncing",
      });
      if (my !== st.seq || !st.on) return;
      if (!create) return stopSync();
      try {
        await (toLocal ? localMkdir(target) : remoteMkdirP(target));
      } catch (e) {
        toast.error("Could not create the folder", e);
        return stopSync();
      }
    }
    if (!(await navigateQuietly(to, target))) return stopSync(`Could not open ${target}.`);
    if (my === st.seq) setAnchor();
  }

  // watch both sides' folder changes
  const onPathChange = (side: Side, path: string) => {
    const st = sync.current;
    if (st.ignore[side] === path) {
      st.ignore[side] = null;
      return;
    }
    if (!st.on || !path || path === st.anchor[side]) return;
    void mirror(side, path);
  };
  useEffect(() => onPathChange("local", local.path), [local.path]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => onPathChange("remote", remote.path), [remote.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // a lost / reopened SFTP session can't be followed
  useEffect(() => {
    if (!sftpId) stopSync();
  }, [sftpId]); // eslint-disable-line react-hooks/exhaustive-deps

  const syncButton = (
    <button
      className={cls("icon-btn", syncOn && "icon-btn--on")}
      title={syncOn ? "Synchronized browsing is ON — click to turn off (Ctrl+Shift+B)" : "Synchronize browsing (Ctrl+Shift+B)"}
      aria-pressed={syncOn}
      onClick={toggleSync}
    >
      <Icon name="link" size={14} />
    </button>
  );

  // ── bookmarks (global, Ctrl+O like WinSCP's location profiles) ──

  async function goBookmark(b: Bookmark) {
    const jobs: Promise<void>[] = [];
    if (b.local)
      jobs.push(
        navigateQuietly("local", b.local).then((ok) => {
          if (ok) sync.current.anchor.local = b.local;
          if (!ok) toast.error(`Bookmark “${b.name}”: local folder not found`, b.local);
        }),
      );
    if (b.remote) {
      if (!sftpId) toast.warn(`Bookmark “${b.name}”: SFTP is not connected`);
      else
        jobs.push(
          navigateQuietly("remote", b.remote).then((ok) => {
            if (ok) sync.current.anchor.remote = b.remote;
            if (!ok) toast.error(`Bookmark “${b.name}”: remote folder not found`, b.remote);
          }),
        );
    }
    await Promise.all(jobs);
  }

  const bookmarkCtx = (): BookmarkContext => ({
    localPath: localRef.current.path,
    remotePath: remoteRef.current.path,
    go: (b) => void goBookmark(b),
  });

  // the main toolbar's bookmark button reaches this pane through the registry
  const bookmarkCtxRef = useRef(bookmarkCtx);
  bookmarkCtxRef.current = bookmarkCtx;
  useEffect(() => registerBookmarkTarget(paneId, () => bookmarkCtxRef.current()), [paneId]);

  const bookmarksMenu = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    showMenu({ clientX: r.left, clientY: r.bottom + 2 }, bookmarkMenuItems(bookmarkCtx()));
  };

  return (
    <div
      className="sftp"
      ref={rootRef}
      onFocus={(e) => {
        const side = (e.target as HTMLElement).closest<HTMLElement>("[data-side]")?.dataset.side;
        if (side === "local" || side === "remote") lastSide.current = side;
      }}
      onKeyDown={(e) => {
        if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === "KeyB") {
          e.preventDefault();
          e.stopPropagation();
          toggleSync();
          return;
        }
        if (!e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
        if (e.key.toLowerCase() === "o") {
          e.preventDefault();
          e.stopPropagation();
          openBookmarkManager(bookmarkCtx());
        } else if (e.code === "BracketLeft" || e.code === "BracketRight") {
          // WinSCP-style: Ctrl+[ copies the local folder, Ctrl+] the remote folder
          e.preventDefault();
          e.stopPropagation();
          const isLocal = e.code === "BracketLeft";
          const path = isLocal ? local.path : remote.path;
          if (!path) return void toast.warn(`No ${isLocal ? "local" : "remote"} folder to copy`);
          void copyText(path).then((ok) =>
            ok ? toast.success(`${isLocal ? "Local" : "Remote"} path copied`, path) : toast.error("Clipboard unavailable"),
          );
        }
      }}
    >
      <div className="sftp-panes">
        <FileList
          side="local"
          paneId={paneId}
          title="Local"
          browser={local}
          parentOf={localParent}
          drives={drives}
          onHome={() => localHomeDir && void local.navigate(localHomeDir)}
          onOpenFile={(e) => void editLocal(e)}
          onDropFiles={onDropFiles}
          menuFor={localMenu}
          onDelete={(sel) => void localDelete(sel)}
          onRename={(e) => void localRenameEntry(e)}
          onMkdir={() => void localNewFolder()}
          transferLabel="Upload"
          onTransfer={(sel) => void upload(sel)}
          onMove={(sel) => void upload(sel, undefined, true)}
          tools={syncButton}
        />
        <div className="sftp-gutter" />
        <div className="sftp-remote">
          {(openError || !live) && (
            <div className="sftp-overlay">
              {!live ? (
                <span>Connection closed — reconnect to browse the server.</span>
              ) : (
                <>
                  <span>SFTP unavailable: {openError}</span>
                </>
              )}
            </div>
          )}
          {!sftpId && !openError && live && <div className="sftp-overlay sftp-overlay--soft">Opening SFTP…</div>}
          <FileList
            side="remote"
            paneId={paneId}
            title={conn?.label ?? "Remote"}
            browser={remote}
            parentOf={posixParent}
            onHome={() => void remote.navigate(remoteHome)}
            onOpenFile={(e) => void editRemote(e)}
            onDropFiles={onDropFiles}
            menuFor={remoteMenu}
            onDelete={(sel) => void remoteDelete(sel)}
            onRename={(e) => void remoteRename(e)}
            onMkdir={() => void remoteMkdir()}
            transferLabel="Download"
            onTransfer={(sel) => void download(sel)}
            onMove={(sel) => void download(sel, undefined, true)}
            dropAttr={{ "data-sftp-remote": paneId }}
            onProperties={remoteProperties}
            owners
            tools={
              <>
                {syncButton}
                <button className="icon-btn" title="Bookmarks (Ctrl+O)" onClick={(e) => bookmarksMenu(e.currentTarget)}>
                  <Icon name="bookmark" size={14} />
                </button>
              </>
            }
          />
        </div>
      </div>
      <TransferPanel paneId={paneId} />
    </div>
  );
}
