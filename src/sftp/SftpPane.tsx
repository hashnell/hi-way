import { useCallback, useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  type FileEntry,
  localDrives,
  localHome,
  localList,
  localMkdir,
  localRemove,
  localRename,
  sftpChmod,
  sftpClose,
  sftpHome,
  sftpList,
  sftpMkdir,
  sftpOpen,
  sftpRemove,
  sftpRename,
} from "../api";
import { confirmDialog, promptDialog } from "../dialogs/Modal";
import { copyText, errMsg, isTauri } from "../lib/util";
import { useApp } from "../state/app";
import { type MenuItem, toast } from "../state/ui";
import { FileList, type FilesDragData } from "./FileList";
import { baseName, localJoin, localParent, permsToOctal, posixJoin, posixParent } from "./paths";
import { TransferPanel } from "./TransferPanel";
import { cancelAllForPane, enqueueTransfer } from "./transfers";
import { useBrowser } from "./useBrowser";

export function SftpPane({ paneId, connId, gen }: { paneId: string; connId: string; gen: number; visible: boolean }) {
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

  async function download(entries: FileEntry[], destDir?: string) {
    const sid = sftpId;
    const dir = destDir ?? localRef.current.path;
    if (!sid || !dir || !entries.length) return;
    const existing = dir === localRef.current.path ? localRef.current.entries : [];
    if (!(await confirmOverwrite(entries.map((e) => e.name), existing, "the local folder"))) return;
    for (const e of entries) {
      enqueueTransfer(
        { paneId, sftpId: sid, dir: "down", name: e.name, src: e.path, dst: localJoin(dir, e.name) },
        () => {
          if (localRef.current.path === dir) void localRef.current.refresh();
        },
      );
    }
  }

  async function upload(entries: FileEntry[], destDir?: string) {
    const sid = sftpId;
    const dir = destDir ?? remoteRef.current.path;
    if (!sid || !dir || !entries.length) {
      if (!sid) toast.warn("SFTP is not connected");
      return;
    }
    const existing = dir === remoteRef.current.path ? remoteRef.current.entries : [];
    if (!(await confirmOverwrite(entries.map((e) => e.name), existing, "the remote folder"))) return;
    for (const e of entries) {
      enqueueTransfer(
        { paneId, sftpId: sid, dir: "up", name: e.name, src: e.path, dst: posixJoin(dir, e.name) },
        () => {
          if (remoteRef.current.path === dir) void remoteRef.current.refresh();
        },
      );
    }
  }

  const onDropFiles = (data: FilesDragData, destDir: string) => {
    if (data.side === "remote") void download(data.entries, destDir);
    else void upload(data.entries, destDir);
  };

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

  async function remoteChmod(sel: FileEntry[]) {
    if (!sftpId || !sel.length) return;
    const v = await promptDialog({
      title: sel.length === 1 ? `Permissions of ${sel[0].name}` : `Permissions of ${sel.length} items`,
      label: "Octal mode",
      initial: permsToOctal(sel[0].permissions),
      hint: "e.g. 644 (rw-r--r--), 755 (rwxr-xr-x), 600 (rw-------)",
      validate: (x) => (/^[0-7]{3,4}$/.test(x.trim()) ? null : "Enter 3 or 4 octal digits"),
    });
    if (v == null) return;
    const mode = parseInt(v.trim(), 8);
    for (const e of sel) {
      try {
        await sftpChmod(sftpId, e.path, mode);
      } catch (err) {
        toast.error(`chmod failed for ${e.name}`, err);
      }
    }
    void remote.refresh();
  }

  const copyPaths = (sel: FileEntry[], dir: string) => {
    const text = sel.length ? sel.map((e) => e.path).join("\n") : dir;
    void copyText(text).then((ok) => (ok ? toast.success("Path copied") : toast.error("Clipboard unavailable")));
  };

  const remoteMenu = (sel: FileEntry[]): MenuItem[] => [
    { label: sel.length > 1 ? `Download ${sel.length} items` : "Download", disabled: !sel.length || !local.path, onClick: () => void download(sel) },
    { separator: true },
    { label: "Rename…", shortcut: "F2", disabled: sel.length !== 1, onClick: () => void remoteRename(sel[0]) },
    { label: "Permissions (chmod)…", disabled: !sel.length, onClick: () => void remoteChmod(sel) },
    { label: "Delete…", shortcut: "Del", danger: true, disabled: !sel.length, onClick: () => void remoteDelete(sel) },
    { separator: true },
    { label: "New folder…", disabled: !remote.path, onClick: () => void remoteMkdir() },
    { label: sel.length ? "Copy path" : "Copy current path", onClick: () => copyPaths(sel, remote.path) },
    { label: "Refresh", shortcut: "F5", onClick: () => void remote.refresh() },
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
    { label: sel.length > 1 ? `Upload ${sel.length} items` : "Upload", disabled: !sel.length || !sftpId, onClick: () => void upload(sel) },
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
    { label: "Refresh", shortcut: "F5", onClick: () => void local.refresh() },
  ];

  return (
    <div className="sftp">
      <div className="sftp-panes">
        <FileList
          side="local"
          paneId={paneId}
          title="Local"
          browser={local}
          parentOf={localParent}
          drives={drives}
          onHome={() => localHomeDir && void local.navigate(localHomeDir)}
          onOpenFile={(e) => void upload([e])}
          onDropFiles={onDropFiles}
          menuFor={localMenu}
          onDelete={(sel) => void localDelete(sel)}
          onRename={(e) => void localRenameEntry(e)}
          onMkdir={() => void localNewFolder()}
          transferLabel="Upload"
          onTransfer={(sel) => void upload(sel)}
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
            onOpenFile={(e) => void download([e])}
            onDropFiles={onDropFiles}
            menuFor={remoteMenu}
            onDelete={(sel) => void remoteDelete(sel)}
            onRename={(e) => void remoteRename(e)}
            onMkdir={() => void remoteMkdir()}
            transferLabel="Download"
            onTransfer={(sel) => void download(sel)}
            dropAttr={{ "data-sftp-remote": paneId }}
          />
        </div>
      </div>
      <TransferPanel paneId={paneId} />
    </div>
  );
}
