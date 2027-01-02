import { editorName } from "../state/editor";
import { getSettings } from "../state/settings";
import { openModal } from "../state/ui";
import { Modal } from "./Modal";

const PREFIX_KEYS: [string, string][] = [
  ["%", "Split side by side"],
  ['"', "Split stacked"],
  ["← ↑ → ↓", "Move focus between panes"],
  ["o / ;", "Next / previous pane"],
  ["{ / }", "Swap pane with previous / next"],
  ["x", "Close pane"],
  ["z", "Zoom pane (toggle)"],
  ["c", "New tab on the same connection"],
  ["n / p", "Next / previous tab"],
  ["1-9, 0", "Select tab 1–10"],
  [",", "Rename tab"],
  ["&", "Close tab"],
  ["s", "Toggle broadcast input to all panes in tab"],
  ["f", "Open SFTP for current connection"],
  ["[ or /", "Search in terminal scrollback"],
  ["?", "This help"],
];

const directKeys = (): [string, string][] => [
  ["Ctrl+Shift+T", "New tab (duplicate connection)"],
  ["Ctrl+Shift+W", "Close pane"],
  ["Ctrl+Tab / Ctrl+Shift+Tab", "Next / previous tab"],
  ["Ctrl+Shift+F", "Search in terminal"],
  ["Ctrl+Shift+C / V", "Copy / paste"],
  ["Ctrl+Shift+Z", "Zoom pane"],
  ["Ctrl+Shift+S", "Snippets: paste a saved snippet into the focused terminal"],
  ["Ctrl+Shift+N", "New note"],
  ["Ctrl+V", "Notes: paste a screenshot, into a note or into the list (click it first) for a new one"],
  ["← / → or Ctrl+Tab", "Snippets / bookmarks dialog: switch group tab (snippets: arrows with an empty filter)"],
  ["Ctrl+O", "SFTP bookmarks (when an SFTP pane is focused)"],
  ["Ctrl+L", "SFTP: edit the folder path (or click the path bar); a pasted path opens right away"],
  ["Ctrl+[ / Ctrl+]", "SFTP: copy the local / remote folder path"],
  ["Drag beside a name / Shift+drag", "SFTP: draw a box to select files (Ctrl or Shift adds to the selection)"],
  ["Shift+click / Ctrl+click", "SFTP: select a range / one more file"],
  ["F5 / F6", "SFTP: copy / move the selection to the other side"],
  ["F7 / Shift+F7", "SFTP: new folder / new empty file"],
  ["Ctrl+Shift+B", "SFTP: synchronized browsing on / off"],
  ["Enter / double-click", `SFTP: open the file in ${editorName()} (remote: saves upload back)`],
  ["F5 (nothing selected) / Ctrl+R", "SFTP: refresh the folder"],
  ["Tab / Shift+Tab", "SFTP: switch between the local and the remote list"],
  ["Alt+↑ / Backspace", "SFTP: up to the parent folder"],
  ["Alt+← / Alt+→", "SFTP: back / forward through the folders you opened"],
  ["Ctrl+Shift+L", "Lock Hi-Way (with a master password)"],
  ["Ctrl+= / Ctrl+- / Ctrl+0", "Zoom the whole app in / out / back to 100%"],
  ["Ctrl+Wheel", "Over a terminal: bigger / smaller font in that pane · elsewhere: zoom the app"],
  ["Alt+Arrows", "Move focus between panes (in an SFTP file list only Alt+↓ does; the prefix + arrows always work)"],
];

export function showKeyHelp() {
  const prefix = getSettings().prefixKey;
  openModal((close) => (
    <Modal title="Keyboard shortcuts" onClose={close} width={560}>
      <div className="keyhelp">
        <section>
          <h4>
            Prefix <kbd>{prefix}</kbd> then…
          </h4>
          <table className="keytable">
            <tbody>
              {PREFIX_KEYS.map(([k, d]) => (
                <tr key={k}>
                  <td>
                    <kbd>{k}</kbd>
                  </td>
                  <td>{d}</td>
                </tr>
              ))}
              <tr>
                <td>
                  <kbd>{prefix}</kbd>
                </td>
                <td>Send the prefix key itself to the terminal</td>
              </tr>
            </tbody>
          </table>
        </section>
        <section>
          <h4>Direct shortcuts</h4>
          <table className="keytable">
            <tbody>
              {directKeys().map(([k, d]) => (
                <tr key={k}>
                  <td>
                    <kbd>{k}</kbd>
                  </td>
                  <td>{d}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </Modal>
  ));
}
