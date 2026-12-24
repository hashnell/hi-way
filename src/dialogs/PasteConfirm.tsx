import { confirmDialog } from "./Modal";

const PREVIEW_LINES = 12;

/**
 * Asks before pasting text with line breaks into a shell that runs each line as it arrives
 * (no bracketed paste), showing exactly what would run. `text` is already sanitized.
 * `running` = how many of the `of` terminals it goes to (broadcast mode) are such shells.
 */
export function confirmMultilinePaste(text: string, { running, of }: { running: number; of: number }): Promise<boolean> {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const more = lines.length - PREVIEW_LINES;
  return confirmDialog({
    title: "Paste and run?",
    message: (
      <>
        <p>
          The text contains line breaks, and{" "}
          {of === 1 ? (
            "this shell runs"
          ) : (
            <>
              broadcast sends it to <strong>{of} terminals</strong>, {running === of ? "which all run" : `${running} of which run${running === 1 ? "s" : ""}`}
            </>
          )}{" "}
          every line the moment it arrives. Check what would run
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
