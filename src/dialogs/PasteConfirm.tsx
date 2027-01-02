import { confirmDialog } from "./Modal";

const PREVIEW_LINES = 12;

/**
 * Asks before pasting text with line breaks into a shell that runs each line as it arrives
 * (no bracketed paste), and before pasting anything into a production server, showing exactly
 * what goes there. `text` is already sanitized.
 * `running` = how many of the `of` terminals it goes to (broadcast mode) would run it at once;
 * `production` = names of those servers; `snippet` = the name of the snippet that is pasted.
 */
export function confirmPaste(
  text: string,
  { running, of, production, snippet }: { running: number; of: number; production: string[]; snippet?: string },
): Promise<boolean> {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const more = lines.length - PREVIEW_LINES;
  const preview = (
    <pre className="paste-preview">
      {lines.slice(0, PREVIEW_LINES).join("\n")}
      {more > 0 ? `\n… ${more} more line${more === 1 ? "" : "s"}` : ""}
    </pre>
  );
  if (production.length) {
    return confirmDialog({
      title: running ? "Run this on production?" : "Paste into production?",
      message: (
        <>
          <p>
            <strong>{production.join(", ")}</strong> {production.length > 1 ? "are marked as production servers" : "is marked as a production server"}.
            {of > 1 && ` Broadcast sends this to ${of} terminals.`}
            {running > 0 && " It runs the moment it arrives."}
            {snippet && ` Snippet “${snippet}”:`}
          </p>
          {preview}
        </>
      ),
      confirmLabel: running ? "Run" : "Paste",
      danger: true,
    });
  }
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
        {preview}
        <p className="hint">
          Text copied from a web page can hold commands you could not see there. You can turn this check off in
          Settings → Behaviour.
        </p>
      </>
    ),
    confirmLabel: "Paste",
  });
}
