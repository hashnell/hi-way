import { confirmDialog } from "./Modal";

const PREVIEW_LINES = 12;

/**
 * Asks before pasting text with line breaks into a shell that runs each line as it arrives
 * (no bracketed paste), showing exactly what would run. `text` is already sanitized.
 */
export function confirmMultilinePaste(text: string): Promise<boolean> {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const more = lines.length - PREVIEW_LINES;
  return confirmDialog({
    title: "Paste and run?",
    message: (
      <>
        <p>
          The text contains line breaks, and this shell runs every line the moment it arrives. Check what would run
          {lines.length > 1 ? ` (${lines.length} lines)` : ""}:
        </p>
        <pre className="paste-preview">
          {lines.slice(0, PREVIEW_LINES).join("\n")}
          {more > 0 ? `\n… ${more} more line${more === 1 ? "" : "s"}` : ""}
        </pre>
        <p className="hint">
          Text copied from a web page can hold commands you could not see there. You can turn this check off in
          Settings → Behaviour.
        </p>
      </>
    ),
    confirmLabel: "Paste",
  });
}
