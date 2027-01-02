// Reminders of notes: when they come up, and what happens then. Hi-Way has to be running for that;
// what came due meanwhile is shown at the next start (or unlock).

import { noteReminderNotify } from "../api";
import { getNotes, useNotes } from "../state/notes";
import { toast, useUi } from "../state/ui";
import { listReady } from "../state/vault";
import { type Reminder, type Repeat, noteName } from "./model";
import { openNote } from "./NoteEditor";
import { openNotesBoard } from "./NotesBoard";

const SNOOZE_MINUTES = 10;

export const REPEATS: { key: Repeat; name: string }[] = [
  { key: "none", name: "Does not repeat" },
  { key: "daily", name: "Every day" },
  { key: "weekly", name: "Every week" },
  { key: "monthly", name: "Every month" },
  { key: "yearly", name: "Every year" },
];

/** The reminder after it came up at `now`: on to its next time, or done. */
export function afterDue(r: Reminder, now: number): Reminder {
  if (r.repeat === "none") return { ...r, done: true };
  const start = r.start ?? r.at;
  const first = new Date(start);
  /** the nth time after the first; clock time and day of the month stay, as far as the month has it */
  const nth = (n: number): number => {
    const d = new Date(start);
    if (r.repeat === "daily") d.setDate(d.getDate() + n);
    else if (r.repeat === "weekly") d.setDate(d.getDate() + 7 * n);
    else {
      d.setDate(1);
      d.setMonth(d.getMonth() + (r.repeat === "monthly" ? n : 12 * n));
      d.setDate(Math.min(first.getDate(), new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    }
    return d.getTime();
  };
  const today = new Date(now);
  const months = (today.getFullYear() - first.getFullYear()) * 12 + today.getMonth() - first.getMonth();
  const passed = { daily: (now - start) / 86_400_000, weekly: (now - start) / (7 * 86_400_000), monthly: months, yearly: months / 12 }[r.repeat];
  // start a little early: days are 23 or 25 hours long when the clocks change
  for (let n = Math.max(1, Math.floor(passed) - 1), end = n + 5; n < end; n++) {
    const at = nth(n);
    if (at > now) return { at, repeat: r.repeat, start };
  }
  return { ...r, done: true }; // no such date
}

export function formatWhen(at: number): string {
  const d = new Date(at);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(d) - day(new Date())) / 86_400_000);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (Math.abs(days) <= 1) return `${days === 0 ? "Today" : days === 1 ? "Tomorrow" : "Yesterday"}, ${time}`;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) })}, ${time}`;
}

/** When reminders are due, for the time the vault is locked and the notes are not here. */
let upcoming: number[] = [];

function notifyWindows() {
  noteReminderNotify().catch((e) => console.warn("reminder notification:", e));
}

function check() {
  const now = Date.now();
  if (!listReady("notes")) {
    if (!upcoming.some((t) => t <= now)) return;
    upcoming = upcoming.filter((t) => t > now);
    notifyWindows(); // the note itself is shown after unlocking
    return;
  }
  const due = getNotes().notes.filter((n) => n.reminder && !n.reminder.done && n.reminder.at <= now);
  for (const n of due) getNotes().setMeta(n.id, { reminder: afterDue(n.reminder!, now) });
  upcoming = getNotes().notes.flatMap((n) => (n.reminder && !n.reminder.done ? [n.reminder.at] : []));
  if (!due.length) return;
  if (!document.hasFocus()) notifyWindows();
  if (due.length > 3) {
    useUi.getState().pushToast({
      kind: "warn",
      text: `${due.length} note reminders are due`,
      detail: due.map((n) => noteName(n)).join(" · "),
      actions: [{ label: "Show notes", onClick: () => openNotesBoard({ reminders: true }) }],
    });
    return;
  }
  for (const n of due) {
    useUi.getState().pushToast({
      kind: "warn",
      text: `Reminder: ${noteName(n)}`,
      detail: formatWhen(n.reminder!.at),
      actions: [
        {
          label: "Open",
          onClick: () => {
            const note = getNotes().notes.find((x) => x.id === n.id);
            if (note) openNote(note);
            else toast.info("This note was deleted");
          },
        },
        {
          label: `In ${SNOOZE_MINUTES} minutes`,
          onClick: () => {
            const r = getNotes().notes.find((x) => x.id === n.id)?.reminder;
            // one that repeats goes on from its first time afterwards
            if (r) getNotes().setMeta(n.id, { reminder: { at: Date.now() + SNOOZE_MINUTES * 60_000, repeat: r.repeat, start: r.start ?? r.at } });
          },
        },
      ],
    });
  }
}

let wired = false;
export function wireReminders() {
  if (wired) return;
  wired = true;
  window.setInterval(check, 5000);
  useNotes.subscribe((s, prev) => {
    if (s.notes !== prev.notes && listReady("notes"))
      upcoming = s.notes.flatMap((n) => (n.reminder && !n.reminder.done ? [n.reminder.at] : []));
  });
}
