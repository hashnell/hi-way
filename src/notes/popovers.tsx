// The small panels above the note dialog's tools: colour, reminder, labels.

import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { cls } from "../lib/util";
import { allLabels, useNotes } from "../state/notes";
import { onEscape } from "../state/ui";
import { MAX_LABEL, NOTE_COLORS, type Reminder, type Repeat, cleanLabel, noteColorVar } from "./model";
import { formatWhen, REPEATS } from "./reminders";

export function Popover({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const off = onEscape(() => close.current());
    const down = (e: PointerEvent) => {
      // its own button closes it by itself
      if (!ref.current?.parentElement?.contains(e.target as Node)) close.current();
    };
    window.addEventListener("pointerdown", down, true);
    return () => {
      off();
      window.removeEventListener("pointerdown", down, true);
    };
  }, []);
  return (
    <div ref={ref} className="note-pop">
      {children}
    </div>
  );
}

export function ColorPicker({ value, onPick }: { value: string; onPick: (key: string) => void }) {
  return (
    <div className="note-colors">
      {NOTE_COLORS.map((c) => (
        <button
          key={c.key}
          type="button"
          className={cls("note-color", !c.key && "note-color--none", c.key === value && "note-color--on")}
          style={{ background: noteColorVar(c.key) }}
          title={c.name}
          aria-label={c.name}
          aria-pressed={c.key === value}
          onClick={() => onPick(c.key)}
        />
      ))}
    </div>
  );
}

/** ms → what <input type="datetime-local"> wants: local time without a zone. */
function toInput(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** `days` from today at `hour` o'clock. */
function dayAt(days: number, hour: number): number {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.setHours(hour, 0, 0, 0);
}

export function ReminderPicker({ value, onPick }: { value: Reminder | null; onPick: (r: Reminder | null) => void }) {
  const [when, setWhen] = useState(() => toInput(value && !value.done ? value.at : dayAt(1, 8)));
  const [repeat, setRepeat] = useState<Repeat>(value?.repeat ?? "none");
  const now = new Date();
  const at = new Date(when).getTime();
  const late = !(at > Date.now());
  const presets: [string, number][] = [
    ["In an hour", Date.now() + 3_600_000],
    ...(now.getHours() < 17 ? [["Later today", dayAt(0, 18)] as [string, number]] : []),
    ["Tomorrow", dayAt(1, 8)],
    ["Next week", dayAt(((8 - now.getDay()) % 7) || 7, 8)],
  ];
  return (
    <form
      className="note-remind"
      onSubmit={(e) => {
        e.preventDefault();
        if (!late) onPick({ at, repeat, start: at });
      }}
    >
      <div className="note-pop__title">Remind me</div>
      {presets.map(([name, t]) => (
        <button key={name} type="button" className="note-pop__row" onClick={() => onPick({ at: t, repeat: "none", start: t })}>
          <span>{name}</span>
          <span className="muted">{formatWhen(t)}</span>
        </button>
      ))}
      <div className="note-pop__sep" />
      <input className="input" type="datetime-local" aria-label="Date and time" value={when} onChange={(e) => setWhen(e.target.value)} />
      <select className="input" aria-label="Repeat" value={repeat} onChange={(e) => setRepeat(e.target.value as Repeat)}>
        {REPEATS.map((r) => (
          <option key={r.key} value={r.key}>
            {r.name}
          </option>
        ))}
      </select>
      <div className="note-remind__foot">
        {value && (
          <button type="button" className="btn btn--sm" onClick={() => onPick(null)}>
            Remove
          </button>
        )}
        <button type="submit" className="btn btn--sm btn--primary" disabled={late} title={late ? "Choose a time to come" : undefined}>
          Save
        </button>
      </div>
      <div className="hint">Comes up while Hi-Way is running; otherwise at its next start.</div>
    </form>
  );
}

export function LabelPicker({ value, onChange }: { value: string[]; onChange: (labels: string[]) => void }) {
  const notes = useNotes((s) => s.notes);
  const [q, setQ] = useState("");
  // a label taken off its last note stays in the list as long as this is open
  const [known] = useState(() => allLabels(notes));
  const all = [...new Set([...known, ...value])];
  const name = cleanLabel(q);
  const shown = all.filter((l) => l.toLowerCase().includes(name.toLowerCase()));
  const exact = all.find((l) => l.toLowerCase() === name.toLowerCase());
  const toggle = (l: string) => onChange(value.includes(l) ? value.filter((x) => x !== l) : [...value, l]);
  return (
    <form
      className="note-labels"
      onSubmit={(e) => {
        e.preventDefault();
        if (!name) return;
        const l = exact ?? name;
        if (!value.includes(l)) onChange([...value, l]);
        setQ("");
      }}
    >
      <div className="note-pop__title">Label note</div>
      <input className="input" placeholder="Label name" maxLength={MAX_LABEL} value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} autoFocus />
      <div className="note-labels__list">
        {shown.map((l) => (
          <label key={l} className="check">
            <input type="checkbox" checked={value.includes(l)} onChange={() => toggle(l)} />
            <span className="tree-label">{l}</span>
          </label>
        ))}
        {!all.length && !name && <div className="hint">No labels yet. Type a name to make one.</div>}
      </div>
      {name && !exact && (
        <button type="submit" className="note-pop__row">
          <span>
            <Icon name="plus" size={12} /> Create “{name}”
          </span>
        </button>
      )}
    </form>
  );
}
