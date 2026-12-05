import type { Reminder, ReminderMode } from "@taskies/wasm";
import { MODE_CHOICES, sameReminder, splitMinutes, UNITS } from "@web/views/defaults";
import { useId, useState } from "react";
import { LuPlus, LuX } from "react-icons/lu";

const FIXED: readonly { kind: "atStart" | "atDue" | "overdue"; label: string }[] = [
  { kind: "atStart", label: "At start" },
  { kind: "atDue", label: "When due" },
  { kind: "overdue", label: "When overdue" },
];

/** The longest "before due" offset: 30 days, in minutes. */
const MAX_MINUTES = 43200;

/** A reminder in words: "When due", "2 hours before due". */
export function reminderText(reminder: Reminder): string {
  if (reminder.kind !== "beforeDue") {
    return FIXED.find((item) => item.kind === reminder.kind)?.label ?? reminder.kind;
  }
  const { amount, unit } = splitMinutes(reminder.minutes);
  const name = UNITS.find((item) => item.value === unit) ?? UNITS[0];
  return `${amount} ${amount === 1 ? name.one : name.many} before due`;
}

/** `reminders` with `reminder` added, or removed when it is already there. */
export function toggled(reminders: Reminder[], reminder: Reminder): Reminder[] {
  return reminders.some((item) => sameReminder(item, reminder))
    ? reminders.filter((item) => !sameReminder(item, reminder))
    : [...reminders, reminder];
}

/** `reminders` with a "before due" offset added (once; the offset is capped at 30 days). */
export function addBefore(reminders: Reminder[], minutes: number): Reminder[] {
  const next: Reminder = { kind: "beforeDue", minutes: Math.min(minutes, MAX_MINUTES) };
  return reminders.some((item) => sameReminder(item, next)) ? reminders : [...reminders, next];
}

type EditorProps = {
  reminders: Reminder[];
  mode: ReminderMode;
  onChange: (reminders: Reminder[], mode: ReminderMode) => void;
};

/** The reminders of a task: when they ring, and how the ring repeats. */
export function RemindersEditor({ reminders, mode, onChange }: EditorProps) {
  const id = useId();
  return (
    <div className="flex flex-col gap-3">
      <ReminderList reminders={reminders} onChange={(next) => onChange(next, mode)} />
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-mode`} className="text-sm text-muted">
          Ring mode
        </label>
        <ModeSelect id={`${id}-mode`} value={mode} onChange={(next) => onChange(reminders, next)} />
      </div>
    </div>
  );
}

/** The ring times: fixed ones as checkboxes, "before due" offsets as removable tags. */
export function ReminderList({
  reminders,
  onChange,
}: {
  reminders: Reminder[];
  onChange: (next: Reminder[]) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {FIXED.map((item) => (
          <label key={item.kind} className="inline-flex items-center gap-1.5 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-[var(--accent)]"
              checked={reminders.some((reminder) => reminder.kind === item.kind)}
              onChange={() => onChange(toggled(reminders, { kind: item.kind }))}
            />
            {item.label}
          </label>
        ))}
      </div>
      {reminders
        .filter((reminder) => reminder.kind === "beforeDue")
        .map((reminder) => (
          <BeforeDue
            key={reminder.minutes}
            minutes={reminder.minutes}
            onRemove={() => onChange(toggled(reminders, reminder))}
          />
        ))}
      <AddBefore onAdd={(minutes) => onChange(addBefore(reminders, minutes))} />
    </div>
  );
}

/** How often a reminder rings. */
export function ModeSelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: ReminderMode;
  onChange: (next: ReminderMode) => void;
}) {
  return (
    <select
      id={id}
      className="chip"
      value={value}
      onChange={(event) => onChange(event.target.value as ReminderMode)}
    >
      {MODE_CHOICES.map((choice) => (
        <option key={choice.value} value={choice.value}>
          {choice.label}
        </option>
      ))}
    </select>
  );
}

function BeforeDue({ minutes, onRemove }: { minutes: number; onRemove: () => void }) {
  const text = reminderText({ kind: "beforeDue", minutes });
  return (
    <span className="inline-flex w-fit items-center gap-1 rounded-md bg-hover py-0.5 pr-1 pl-2 text-xs">
      {text}
      <button
        type="button"
        className="icon-button size-5"
        aria-label={`Remove reminder ${text}`}
        onClick={onRemove}
      >
        <LuX aria-hidden size={12} />
      </button>
    </span>
  );
}

function AddBefore({ onAdd }: { onAdd: (minutes: number) => void }) {
  const [amount, setAmount] = useState(1);
  const [unit, setUnit] = useState<number>(60);
  return (
    <span className="flex flex-wrap items-center gap-2">
      <input
        type="number"
        aria-label="Reminder amount"
        className="chip w-16"
        min={1}
        max={999}
        value={amount}
        onChange={(event) => setAmount(Math.max(1, Math.floor(Number(event.target.value) || 1)))}
      />
      <select
        aria-label="Reminder unit"
        className="chip"
        value={unit}
        onChange={(event) => setUnit(Number(event.target.value))}
      >
        {UNITS.map((item) => (
          <option key={item.value} value={item.value}>
            {item.many} before due
          </option>
        ))}
      </select>
      <button type="button" className="chip" onClick={() => onAdd(amount * unit)}>
        <LuPlus aria-hidden size={14} />
        Add reminder
      </button>
    </span>
  );
}
