// The program files are edited with (Settings → File transfer).
import { openInEditor } from "../api";
import { getSettings, useSettings } from "./settings";

const NAMES: Record<string, string> = {
  code: "VS Code",
  vscodium: "VSCodium",
  cursor: "Cursor",
  "notepad++": "Notepad++",
  sublime_text: "Sublime Text",
  zed: "Zed",
  notepad: "Notepad",
};

/** What to call the editor at `path` ("" = Notepad). */
export function editorLabel(path: string): string {
  if (!path) return "Notepad";
  const file = (path.split(/[\\/]/).pop() ?? path).replace(/\.exe$/i, "");
  return NAMES[file.toLowerCase()] ?? file;
}

export const editorName = () => editorLabel(getSettings().editorPath);
export const useEditorName = () => useSettings((s) => editorLabel(s.editorPath));

/** Opens a local file in the chosen editor. */
export const editFile = (path: string) => openInEditor(path, getSettings().editorPath || null);
