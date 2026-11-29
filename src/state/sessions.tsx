// Session store operations (thin wrappers that keep local state in sync with the backend).
import { type Folder, type SessionProfile, storeDeleteSession, storeLoad, storeSetFolders, storeUpsertSession } from "../api";
import { confirmDialog, promptDialog } from "../dialogs/Modal";
import { errMsg, uuid } from "../lib/util";
import { getApp } from "./app";
import { toast } from "./ui";

export async function loadStore() {
  try {
    const s = await storeLoad();
    getApp().setStore(s);
  } catch (e) {
    getApp().setStoreError(errMsg(e));
  }
}

export function newSessionTemplate(folderId: string | null = null): SessionProfile {
  return {
    id: uuid(),
    name: "",
    folderId,
    host: "",
    port: 22,
    username: "",
    auth: "password",
    keyPath: null,
    jumpSessionId: null,
    startupCommand: null,
    forwards: [],
    colorTag: null,
    term: {},
    savePassword: false,
  };
}

export async function saveSession(s: SessionProfile, password?: string | null, passphrase?: string | null) {
  const saved = await storeUpsertSession(s, password, passphrase);
  getApp().upsertSessionLocal(saved ?? s);
  return saved ?? s;
}

export async function deleteSession(id: string) {
  const s = getApp().sessions.find((x) => x.id === id);
  if (!s) return;
  const ok = await confirmDialog({
    title: "Delete session?",
    message: (
      <>
        Delete <strong>{s.name || s.host}</strong>? Saved secrets for this session are removed as well.
      </>
    ),
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  try {
    await storeDeleteSession(id);
    getApp().removeSessionLocal(id);
  } catch (e) {
    toast.error("Could not delete session", e);
  }
}

export async function duplicateSession(id: string) {
  const s = getApp().sessions.find((x) => x.id === id);
  if (!s) return;
  const copy: SessionProfile = {
    ...s,
    id: uuid(),
    name: `${s.name || s.host} (copy)`,
    savePassword: false,
    hasPassword: false,
    hasPassphrase: false,
    forwards: s.forwards.map((f) => ({ ...f, id: uuid() })),
  };
  try {
    await saveSession(copy);
    toast.success("Session duplicated", "Saved secrets are not copied.");
  } catch (e) {
    toast.error("Could not duplicate session", e);
  }
}

export async function moveSession(id: string, folderId: string | null) {
  const s = getApp().sessions.find((x) => x.id === id);
  if (!s || s.folderId === folderId) return;
  const updated = { ...s, folderId };
  getApp().upsertSessionLocal(updated);
  try {
    await saveSession(updated);
  } catch (e) {
    getApp().upsertSessionLocal(s);
    toast.error("Could not move session", e);
  }
}

async function persistFolders(next: Folder[]) {
  const prev = getApp().folders;
  getApp().setFoldersLocal(next);
  try {
    await storeSetFolders(next);
    return true;
  } catch (e) {
    getApp().setFoldersLocal(prev);
    toast.error("Could not save folders", e);
    return false;
  }
}

export async function newFolder(parentId: string | null = null) {
  const name = await promptDialog({
    title: "New folder",
    label: "Folder name",
    validate: (v) => (v.trim() ? null : "Name required"),
  });
  if (!name) return;
  await persistFolders([...getApp().folders, { id: uuid(), name: name.trim(), parentId }]);
}

export async function renameFolder(id: string) {
  const f = getApp().folders.find((x) => x.id === id);
  if (!f) return;
  const name = await promptDialog({
    title: "Rename folder",
    label: "Folder name",
    initial: f.name,
    validate: (v) => (v.trim() ? null : "Name required"),
  });
  if (!name || name.trim() === f.name) return;
  await persistFolders(getApp().folders.map((x) => (x.id === id ? { ...x, name: name.trim() } : x)));
}

export function isDescendant(folders: Folder[], id: string, ancestorId: string): boolean {
  let cur = folders.find((f) => f.id === id);
  const seen = new Set<string>();
  while (cur && cur.parentId && !seen.has(cur.id)) {
    if (cur.parentId === ancestorId) return true;
    seen.add(cur.id);
    cur = folders.find((f) => f.id === cur!.parentId);
  }
  return false;
}

export async function moveFolder(id: string, parentId: string | null) {
  const folders = getApp().folders;
  if (id === parentId) return;
  if (parentId && isDescendant(folders, parentId, id)) return toast.warn("Can't move a folder into itself");
  await persistFolders(folders.map((f) => (f.id === id ? { ...f, parentId } : f)));
}

export async function deleteFolder(id: string) {
  const { folders, sessions } = getApp();
  const f = folders.find((x) => x.id === id);
  if (!f) return;
  const childSessions = sessions.filter((s) => s.folderId === id);
  const childFolders = folders.filter((x) => x.parentId === id);
  const ok = await confirmDialog({
    title: "Delete folder?",
    message:
      childSessions.length || childFolders.length ? (
        <>
          Delete <strong>{f.name}</strong>? Its {childSessions.length} session(s) and {childFolders.length} subfolder(s) move up
          one level.
        </>
      ) : (
        <>
          Delete the empty folder <strong>{f.name}</strong>?
        </>
      ),
    confirmLabel: "Delete folder",
    danger: true,
  });
  if (!ok) return;
  for (const s of childSessions) await moveSession(s.id, f.parentId);
  await persistFolders(
    getApp()
      .folders.filter((x) => x.id !== id)
      .map((x) => (x.parentId === id ? { ...x, parentId: f.parentId } : x)),
  );
}
