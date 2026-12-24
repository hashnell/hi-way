// xterm hands everything meant for the shell to onData: what the user types, and the answers it
// gives by itself to queries in the terminal output ("where is the cursor?", "which colors?").
// In broadcast mode only the former may go to the other panes. An answer arriving in a shell
// that never asked is typed into its command line, by a server that chose to ask.

/**
 * Is this one of xterm's own answers (or a focus report), not user input? Every answer arrives
 * as one onData call of its own:
 * - `ESC [ ? …` / `ESC [ > …` / `ESC [ = …`: device attributes, modes; no key sends these
 * - `ESC [ … $y`: mode reports; `ESC [ … n`: status; `ESC [ row ; col R`: cursor position
 * - `ESC [ … t`: window size; `ESC [ I` / `ESC [ O`: focus gained / lost
 * - `ESC ] … ST`, `ESC P … ST`: colors, settings
 * Shift+F3 and the like look the same as a cursor position (`ESC [ 1 ; 2 R`) and count as one.
 */
export function isTerminalReply(data: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^\x1b(?:\[(?:[?>=][^]*|[IO]|[\d;]*\$y|\d+n|\d+;\d+R|\d+(?:;\d+)*t)|[\]PX^_][^]*(?:\x07|\x1b\\))$/.test(data);
}
