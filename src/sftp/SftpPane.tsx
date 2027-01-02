import { useCallback, useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  editTempCleanup,
  editTempFile,
  editTempSynced,
  localMtime,
  type FileEntry,
  localDrives,
  localHome,
  localCreateFile,
  localDeletePermanent,
  localList,
  localMkdir,
  localRemove,
  localRename,
  sftpClose,
  sftpCreateFile,
  sftpHome,
  sftpList,
  sftpMkdir,
  sftpOpen,
  sftpRemove,
  sftpRename,
  sftpStat,
} from "../api";
import { type BookmarkContext, bookmarkMenuItems, openBookmarkManager, registerBookmarkTarget } from "../dialogs/BookmarkDialogs";
import { showEditLeftovers } from "../dialogs/EditLeftovers";
import { confirmDialog, promptDialog } from "../dialogs/Modal";
import { Icon } from "../components/Icon";
import { cls, copyText, errMsg, formatBytes, isTauri } from "../lib/util";
import { ConnLost } from "../components/ConnLost";
import { getApp, useApp } from "../state/app";
import type { Bookmark } from "../state/bookmarks";
import { editFile, editorName, useEditorName } from "../state/editor";
import { type MenuItem, anyModalOpen, showMenu, toast } from "../state/ui";
import { askArchiveName, compress, extract } from "./archive";
import { FileList, type FilesDragData } from "./FileList";
import {
  applySteps,
  archiveStem,
  baseName,
  crumbs,
  distinctNames,
  localJoin,
  localParent,
  localSep,
  nameKey,
  pathSteps,
  posixJoin,
  posixParent,
  safeLocalName,
} from "./paths";
import { openRemoteProperties } from "./PropertiesDialog";
import { TransferPanel } from "./TransferPanel";
import { cancelAllForPane, enqueueTransfer, namesUnderWay } from "./transfers";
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
  const editor = useEditorName();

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
        void localRef.current.navigate(getApp().panes[paneId]?.folders?.local ?? h, h);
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
    // a tab of the last time: `gen` changes once it is connected
    if (getApp().connections[connId]?.status !== "connected") return;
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

  // once the remote lister is ready, go to the folder of before (a reconnect, a restart) or home
  useEffect(() => {
    if (!sftpId) return;
    const last = getApp().panes[paneId]?.folders?.remote;
    sftpHome(sftpId)
      .catch(() => "/")
      .then((h) => {
        setRemoteHome(h || "/");
        void remote.navigate(last ?? (h || "/"), h || "/");
      });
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

  /**
   * The name each item gets in the destination folder. No two are the same file there, and
   * replacing something that is there already is asked for first. Null = the user said no.
   */
  async function planNames(side: "local" | "remote", sid: string, dir: string, items: { name: string; isDir: boolean }[]) {
    const ignoreCase = side === "local" && localSep(dir) === "\\";
    // Listed afresh: this may not be the folder shown, and what is shown may be out of date.
    // If that fails, nothing gets lost: the backend replaces only what was agreed to here.
    const listed = await (side === "local" ? localList(dir) : sftpList(sid, dir)).catch(() => []);
    const existing = [...listed.map((e) => e.name), ...namesUnderWay(side === "local" ? "down" : "up", sid, dir)];
    const there = new Set(existing.map((n) => nameKey(n, ignoreCase)));
    const plan = distinctNames(items, ignoreCase, existing).map((name) => ({ name, overwrite: there.has(nameKey(name, ignoreCase)) }));
    const clash = plan.filter((p) => p.overwrite).map((p) => p.name);
    if (clash.length && !(await confirmOverwrite(clash, side === "local" ? "the local folder" : "the remote folder"))) return null;
    const renamed = plan.filter((p, i) => p.name !== items[i].name).map((p) => p.name);
    if (renamed.length) {
      toast.info(
        `Saving ${renamed.length === 1 ? "an item" : `${renamed.length} items`} under another name`,
        `Items with the same name would replace each other${ignoreCase ? " (on this PC, upper and lower case are the same)" : ""}: ${renamed.slice(0, 5).join(", ")}${renamed.length > 5 ? "…" : ""}`,
      );
    }
    return plan;
  }

  function confirmOverwrite(clash: string[], destLabel: string) {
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
    const plan = await planNames("local", sid, dir, items.map(({ e, local }) => ({ name: local, isDir: e.isDir })));
    if (!plan) return;
    items.forEach(({ e }, i) => {
      enqueueTransfer(
        { paneId, sftpId: sid, dir: "down", name: e.name, src: e.path, dst: localJoin(dir, plan[i].name), overwrite: plan[i].overwrite },
        () => {
          if (localRef.current.path === dir) void localRef.current.refresh();
          if (!move) return;
          sftpRemove(sid, e.path, e.isDir)
            .catch((err) => toast.error(`Downloaded ${e.name}, but could not delete it from the server`, err))
            .finally(() => void remoteRef.current.refresh());
        },
      );
    });
  }

  async function upload(entries: FileEntry[], destDir?: string, move = false) {
    const sid = sftpId;
    const dir = destDir ?? remoteRef.current.path;
    if (!sid || !dir || !entries.length) {
      if (!sid) toast.warn("SFTP is not connected");
      return;
    }
    if (move && !(await confirmMove(entries, "up"))) return;
    const plan = await planNames("remote", sid, dir, entries);
    if (!plan) return;
    entries.forEach((e, i) => {
      enqueueTransfer(
        { paneId, sftpId: sid, dir: "up", name: e.name, src: e.path, dst: posixJoin(dir, plan[i].name), overwrite: plan[i].overwrite },
        () => {
          if (remoteRef.current.path === dir) void remoteRef.current.refresh();
          if (!move) return;
          localDeletePermanent(e.path)
            .catch((err) => toast.error(`Uploaded ${e.name}, but could not delete the local copy`, err))
            .finally(() => void localRef.current.refresh());
        },
      );
    });
  }

  const onDropFiles = (data: FilesDragData, destDir: string) => {
    if (data.side === "remote") void download(data.entries, destDir);
    else void upload(data.entries, destDir);
  };

  // ── open in the editor: Notepad or the one from the settings (double-click / Enter) ──
  // Local files open directly. Remote files are downloaded to a private temp folder and
  // opened; every save is uploaded back (like WinSCP's edit). Opening the file again shows what
  // the server has now: if that is no longer what the copy has, it is downloaded again. Temp
  // copies are removed when the pane closes (or Hi-Way quits), except ones with changes that
  // did not get uploaded.

  interface EditSession {
    name: string;
    remote: string;
    local: string;
    mtime: number | null;
    busy: boolean;
    /** the last save did not reach the server */
    unsent: boolean;
  }
  /** By temp path. A file can have several: the editor may still show an older copy. */
  const edits = useRef(new Map<string, EditSession>());
  /** remote files being opened, so that a second Enter meanwhile does not open them twice */
  const opening = useRef(new Set<string>());
  const sftpIdRef = useRef(sftpId);
  sftpIdRef.current = sftpId;
  const BIG = 20 * 1024 * 1024;

  /** The server has the copy as saved at `mtime`. If this gets lost, the copy is kept, not deleted. */
  const noteSynced = (local: string, mtime: number | null) => {
    if (mtime != null) editTempSynced(local, mtime).catch(() => {});
  };

  async function confirmBig(e: FileEntry) {
    if (e.size <= BIG) return true;
    return confirmDialog({
      title: "Open a large file?",
      message: (
        <>
          <code>{e.name}</code> is {formatBytes(e.size)}. {editorName()} may be slow with files this big. Open it anyway?
        </>
      ),
      confirmLabel: "Open",
    });
  }

  async function editLocal(e: FileEntry) {
    if (!(await confirmBig(e))) return;
    editFile(e.path).catch((err) => toast.error(`Could not open ${e.name}`, err));
  }

  /** Whether the copy is what to open: it has changes the server lacks, or is what the server has. */
  async function copyIsCurrent(ed: EditSession, sid: string) {
    try {
      const m = await localMtime(ed.local);
      if (m == null) return false; // deleted
      if (ed.busy || ed.unsent || m !== ed.mtime) return true;
      const [there, here] = await Promise.all([sftpStat(sid, [ed.remote]), localList(localParent(ed.local) ?? "")]);
      if (ed.busy || ed.unsent) return true; // saved meanwhile
      const copy = here.find((f) => f.name === baseName(ed.local));
      // transfers keep the modification time, so the same version has the same time and size
      return !!copy && there[0]?.size === copy.size && there[0].mtime === copy.mtime;
    } catch {
      return false; // the download says what is wrong
    }
  }

  async function editRemote(e: FileEntry) {
    const sid = sftpId;
    if (!sid) return toast.warn("SFTP is not connected");
    if (opening.current.has(e.path)) return;
    opening.current.add(e.path);
    const opened = () => opening.current.delete(e.path);

    const last = [...edits.current.values()].filter((ed) => ed.remote === e.path).pop();
    if (last && (await copyIsCurrent(last, sid))) {
      opened();
      if (last.unsent) toast.warn(`The last save of ${e.name} is not on the server`, "This is your copy. Save it again to upload it.");
      editFile(last.local).catch((err) => toast.error(`Could not open ${e.name}`, err));
      return;
    }
    if (!(await confirmBig(e))) return void opened();
    let local: string;
    try {
      // never over the older copy: that may still be open in the editor, with changes not saved yet
      local = await editTempFile(e.name);
    } catch (err) {
      opened();
      return toast.error(`Could not open ${e.name}`, err);
    }
    const ed: EditSession = { name: e.name, remote: e.path, local, mtime: null, busy: true, unsent: false };
    edits.current.set(local, ed);
    enqueueTransfer(
      { paneId, sftpId: sid, dir: "down", name: e.name, src: e.path, dst: local, overwrite: true },
      () => {
        void localMtime(local)
          .then((m) => {
            ed.mtime = m;
            ed.busy = false;
            noteSynced(local, m);
            return editFile(local);
          })
          .then(() => toast.info(`Editing ${e.name} in ${editorName()}`, "Each save is uploaded back to the server."))
          .catch((err) => toast.error(`Could not open ${e.name}`, err))
          .finally(opened);
      },
      () => {
        opened();
        edits.current.delete(local);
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
            // in place: a server goes on writing to a log that was emptied here, not to a deleted one
            { paneId, sftpId: sid, dir: "up", name: ed.name, src: ed.local, dst: ed.remote, overwrite: true, inPlace: true },
            () => {
              ed.mtime = m;
              ed.busy = false;
              ed.unsent = false;
              noteSynced(ed.local, m);
              toast.success(`Saved ${ed.name} to the server`);
              if (posixParent(ed.remote) === remoteRef.current.path) void remoteRef.current.refresh();
            },
            () => {
              ed.mtime = m; // don't retry until the next save
              ed.busy = false;
              ed.unsent = true;
            },
          );
        });
      }
    }, 1500);
    const list = edits.current;
    return () => {
      window.clearInterval(timer);
      const ended = [...list.values()].map((ed) => editTempCleanup(ed.local).catch(() => []));
      void Promise.all(ended).then((kept) => showEditLeftovers(kept.flat()));
      list.clear();
    };
  }, [paneId]);

  // ── reveal: after a rename the list selects the entry again (under its new name), and a new
  // folder once it is made. A path that is not in the list only gives the list the keyboard. ──

  const [reveal, setReveal] = useState<Record<"local" | "remote", { path: string; seq: number } | null>>({
    local: null,
    remote: null,
  });
  const revealSeq = useRef(0);
  const revealIn = (side: "local" | "remote", path: string) =>
    setReveal((r) => ({ ...r, [side]: { path, seq: ++revealSeq.current } }));

  // ── remote file operations ──

  async function remoteRename(e: FileEntry) {
    if (!sftpId) return;
    const name = await promptDialog({
      title: "Rename",
      label: "New name",
      initial: e.name,
      validate: (v) => (!v.trim() ? "Name required" : v.includes("/") ? "Name must not contain /" : null),
    });
    if (name == null || name.trim() === e.name) return revealIn("remote", e.path);
    const to = posixJoin(posixParent(e.path) ?? "/", name.trim());
    try {
      await sftpRename(sftpId, e.path, to);
    } catch (err) {
      toast.error("Rename failed", err);
      return revealIn("remote", e.path);
    }
    await remoteRef.current.refresh();
    revealIn("remote", to);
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
    if (!name) return revealIn("remote", remote.path);
    const path = posixJoin(remote.path, name.trim());
    try {
      await sftpMkdir(sftpId, path);
    } catch (err) {
      toast.error("Could not create folder", err);
      return revealIn("remote", remote.path);
    }
    await remoteRef.current.refresh();
    revealIn("remote", path);
  }

  async function remoteNewFile() {
    if (!sftpId || !remote.path) return;
    const name = await promptDialog({
      title: "New file",
      label: "File name",
      validate: (v) => (!v.trim() ? "Name required" : v.includes("/") ? "Name must not contain /" : null),
    });
    if (!name) return revealIn("remote", remote.path);
    const path = posixJoin(remote.path, name.trim());
    let ok = true;
    try {
      await sftpCreateFile(sftpId, path);
    } catch (err) {
      ok = false;
      toast.error("Could not create the file", err);
    }
    await remoteRef.current.refresh();
    revealIn("remote", ok ? path : remote.path);
  }

  /** Shows the result of something that took its time: the user may be in another folder by now. */
  async function showResult(path: string | null, dir: string) {
    if (remoteRef.current.path !== dir) return;
    await remoteRef.current.refresh();
    if (path && posixParent(path) === dir) revealIn("remote", path);
  }

  async function remoteCompress(sel: FileEntry[]) {
    const dir = remote.path;
    if (!sftpId || !dir || !sel.length) return;
    const only = sel.length === 1 ? sel[0] : null;
    const suggested = only ? (only.isDir ? only.name : only.name.replace(/(?<=.)\.[^.]+$/, "")) : baseName(dir) || "archive";
    const name = await askArchiveName({ suggested, count: sel.length, taken: new Set(remoteRef.current.entries.map((e) => e.name)) });
    if (!name) return revealIn("remote", dir);
    await showResult(await compress(sftpId, dir, sel.map((e) => e.name), name), dir);
  }

  async function remoteExtract(e: FileEntry, here: boolean) {
    const dir = remote.path;
    if (!sftpId) return;
    await showResult(await extract(sftpId, e.path, here), dir);
  }

  const extractItems = (sel: FileEntry[]): MenuItem[] => {
    const stem = sel.length === 1 && !sel[0].isDir ? archiveStem(sel[0].name) : null;
    if (!stem) return [];
    return [
      { label: "Extract here", onClick: () => void remoteExtract(sel[0], true) },
      { label: `Extract to “${stem.length > 40 ? `${stem.slice(0, 39)}…` : stem}”`, onClick: () => void remoteExtract(sel[0], false) },
    ];
  };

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
    { label: `Edit in ${editor}`, shortcut: "Enter", disabled: sel.length !== 1 || sel[0].isDir, onClick: () => void editRemote(sel[0]) },
    { label: sel.length > 1 ? `Download ${sel.length} items` : "Download", shortcut: "F5", disabled: !sel.length || !local.path, onClick: () => void download(sel) },
    { label: "Move to local folder…", shortcut: "F6", disabled: !sel.length || !local.path, onClick: () => void download(sel, undefined, true) },
    { separator: true },
    { label: "Rename…", shortcut: "F2", disabled: sel.length !== 1, onClick: () => void remoteRename(sel[0]) },
    { label: "Delete…", shortcut: "Del", danger: true, disabled: !sel.length, onClick: () => void remoteDelete(sel) },
    { separator: true },
    { label: "Compress…", disabled: !sel.length || !sftpId, onClick: () => void remoteCompress(sel) },
    ...extractItems(sel),
    { separator: true },
    { label: "New folder…", shortcut: "F7", disabled: !remote.path, onClick: () => void remoteMkdir() },
    { label: "New file…", shortcut: "Shift+F7", disabled: !remote.path, onClick: () => void remoteNewFile() },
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
    if (name == null || name.trim() === e.name) return revealIn("local", e.path);
    const parent = localParent(e.path) ?? local.path;
    const to = localJoin(parent, name.trim());
    let ok = true;
    try {
      await localRename(e.path, to);
    } catch (err) {
      ok = false;
      toast.error("Rename failed", err);
    }
    await localRef.current.refresh();
    revealIn("local", ok ? to : e.path);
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
    if (!name) return revealIn("local", local.path);
    const path = localJoin(local.path, name.trim());
    let ok = true;
    try {
      await localMkdir(path);
    } catch (err) {
      ok = false;
      toast.error("Could not create folder", err);
    }
    await localRef.current.refresh();
    revealIn("local", ok ? path : local.path);
  }

  async function localNewFile() {
    if (!local.path) return;
    const name = await promptDialog({
      title: "New file",
      label: "File name",
      // "a:b" would be a hidden stream of a file "a", and "con" a device
      validate: (v) => validName(v) ?? (localSep(local.path) === "\\" && safeLocalName(v.trim()) !== v.trim() ? "Windows does not allow this name" : null),
    });
    if (!name) return revealIn("local", local.path);
    const path = localJoin(local.path, name.trim());
    let ok = true;
    try {
      await localCreateFile(path);
    } catch (err) {
      ok = false;
      toast.error("Could not create the file", err);
    }
    await localRef.current.refresh();
    revealIn("local", ok ? path : local.path);
  }

  const localMenu = (sel: FileEntry[]): MenuItem[] => [
    { label: `Edit in ${editor}`, shortcut: "Enter", disabled: sel.length !== 1 || sel[0].isDir, onClick: () => void editLocal(sel[0]) },
    { label: sel.length > 1 ? `Upload ${sel.length} items` : "Upload", shortcut: "F5", disabled: !sel.length || !sftpId, onClick: () => void upload(sel) },
    { label: "Move to server…", shortcut: "F6", disabled: !sel.length || !sftpId, onClick: () => void upload(sel, undefined, true) },
    { separator: true },
    { label: "Rename…", shortcut: "F2", disabled: sel.length !== 1, onClick: () => void localRenameEntry(sel[0]) },
    { label: "Move to Recycle Bin…", shortcut: "Del", danger: true, disabled: !sel.length, onClick: () => void localDelete(sel) },
    { separator: true },
    { label: "New folder…", shortcut: "F7", disabled: !local.path, onClick: () => void localNewFolder() },
    { label: "New file…", shortcut: "Shift+F7", disabled: !local.path, onClick: () => void localNewFile() },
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

  // kept with the tab, for a reconnect and for the next start
  useEffect(() => {
    if (local.path) getApp().setPaneFolder(paneId, "local", local.path);
  }, [paneId, local.path]);
  useEffect(() => {
    if (remote.path) getApp().setPaneFolder(paneId, "remote", remote.path);
  }, [paneId, remote.path]);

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

  /** Opens a bookmark's folders. One with both a local and a remote folder turns synchronized
   * browsing on once both have opened, paired from those two folders. */
  async function goBookmark(b: Bookmark) {
    const jobs: Promise<boolean>[] = [];
    if (b.local)
      jobs.push(
        navigateQuietly("local", b.local).then((ok) => {
          if (ok) sync.current.anchor.local = b.local;
          if (!ok) toast.error(`Bookmark “${b.name}”: local folder not found`, b.local);
          return ok;
        }),
      );
    if (b.remote) {
      if (!sftpId) toast.warn(`Bookmark “${b.name}”: SFTP is not connected`);
      else
        jobs.push(
          navigateQuietly("remote", b.remote).then((ok) => {
            if (ok) sync.current.anchor.remote = b.remote;
            if (!ok) toast.error(`Bookmark “${b.name}”: remote folder not found`, b.remote);
            return ok;
          }),
        );
    }
    const results = await Promise.all(jobs);
    if (!b.local || !b.remote || results.length !== 2 || !results.every(Boolean)) return;
    const st = sync.current;
    st.seq++; // a mirror still running from before the bookmark must not move a side
    st.anchor = { local: b.local, remote: b.remote };
    if (st.on) return;
    st.on = true;
    setSyncOn(true);
    toast.success("Synchronized browsing is on", "Changing folder on one side changes the other side too.");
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
        // Tab / Shift+Tab: to the other file list, like two browser tabs (not from the path field)
        if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
          const el = e.target as HTMLElement;
          const side = el.closest<HTMLElement>("[data-side]")?.dataset.side;
          if (!side || el.closest("input, textarea")) return;
          e.preventDefault();
          const other = side === "local" ? "remote" : "local";
          rootRef.current?.querySelector<HTMLElement>(`[data-side="${other}"] .fl-body`)?.focus({ preventScroll: true });
          return;
        }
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
          reveal={reveal.local}
          onMkdir={() => void localNewFolder()}
          onNewFile={() => void localNewFile()}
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
                conn ? (
                  <ConnLost conn={conn} otherwise={conn.lazy ? "Not connected yet." : "Connection closed — reconnect to browse the server."} />
                ) : (
                  <span>Connection closed.</span>
                )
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
            reveal={reveal.remote}
            onMkdir={() => void remoteMkdir()}
            onNewFile={() => void remoteNewFile()}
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
