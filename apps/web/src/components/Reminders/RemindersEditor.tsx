import { type Due, firstRings, type Reminder, type ReminderMode } from "@taskies/wasm";
import { DateTimeReminders } from "@web/components/Reminders/DateTimeReminders";
import { RingNote, useRingAccess } from "@web/components/Reminders/RingAccess";
import { useUi } from "@web/components/Shell/ui";
import { useReminders } from "@web/reminders/hooks";
import { reminderOptions } from "@web/reminders/options";
import { dueLabel } from "@web/views/dates";
import {
  describeReminder,
  MODE_CHOICES,
  sameReminder,
  splitMinutes,
  UNITS,
} from "@web/views/defaults";
import { useWorkspace } from "@web/workspace/hooks";
import { type ReactNode, useId, useState } from "react";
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
  if (reminder.kind === "atDateTime") return describeReminder(reminder);
  if (reminder.kind !== "beforeDue" && reminder.kind !== "interval") {
    return FIXED.find((item) => item.kind === reminder.kind)?.label ?? reminder.kind;
  }
  const { amount, unit } = splitMinutes(reminder.minutes);
  const name = UNITS.find((item) => item.value === unit) ?? UNITS[0];
  const duration = `${amount} ${amount === 1 ? name.one : name.many}`;
  return reminder.kind === "interval" ? `Every ${duration}` : `${duration} before due`;
}

/**
 * When a reminder rings, from its first ring `at` (`firstRings`): "Today 17:00", "Daily from
 * Tomorrow 09:00", or the date it still needs.
 */
export function ringText(reminder: Reminder, at: string | null, today: string): string {
  if (at === null) return reminder.kind === "atStart" ? "Needs a start date" : "Needs a due date";
  const time = at.slice(11);
  const label = dueLabel({ date: at.slice(0, 10), time }, today);
  const scheduled = reminder.kind === "atDateTime" || reminder.kind === "interval";
  if (scheduled && !time.endsWith(":00")) return `${label}:${time.slice(-2)}`;
  return reminder.kind === "overdue" ? `Daily from ${label}` : label;
}

/** A task's dates, for the ring times beside its reminders. */
export type Dates = { start: Due | null; due: Due | null };

/** When each reminder rings for these dates, in words (`ringText`), with the reminder time set. */
export function useRings(dates: Dates): (reminder: Reminder) => string {
  const workspace = useWorkspace();
  const { today } = useUi();
  const options = reminderOptions(workspace.settings());
  return (reminder) => {
    const [at] = firstRings([reminder], dates.start, dates.due, options);
    return ringText(reminder, at ?? null, today);
  };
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
  dates: Dates;
  onChange: (reminders: Reminder[], mode: ReminderMode) => void;
};

/** The reminders of a task: when they ring, and how the ring repeats. */
export function RemindersEditor({ reminders, mode, dates, onChange }: EditorProps) {
  const id = useId();
  return (
    <div className="flex flex-col gap-3 max-md:gap-4">
      <ReminderList
        reminders={reminders}
        mode={mode}
        dates={dates}
        onChange={(next) => onChange(next, mode)}
      />
      <div className="flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch">
        <label htmlFor={`${id}-mode`} className="text-sm text-muted max-md:text-base">
          Ring Mode
        </label>
        <ModeSelect id={`${id}-mode`} value={mode} onChange={(next) => onChange(reminders, next)} />
      </div>
    </div>
  );
}

/**
 * The ring times: fixed ones as switch rows, "before due" offsets as rows with a remove button;
 * on a task, each switched on one says when it rings.
 * Adding one asks for notifications (and Android alarms) the first time, and while reminders
 * are set, a note says what still keeps them from ringing.
 */
export function ReminderList({
  reminders,
  mode,
  dates,
  onChange,
}: {
  reminders: Reminder[];
  /** The task's dates; the defaults form has none. */
  dates?: Dates;
  /** The ring mode, when the ringing modes' lock screen access matters. */
  mode?: ReminderMode;
  onChange: (next: Reminder[]) => void;
}) {
  const access = useRingAccess();
  const browser = useReminders()?.platform === "browser";
  const rings = useRings(dates ?? { start: null, due: null });
  const when = (reminder: Reminder) =>
    dates && <span className="block text-xs text-muted max-md:text-sm">{rings(reminder)}</span>;
  const change = (next: Reminder[]) => {
    onChange(next);
    if (next.length > reminders.length) access.ask();
  };
  return (
    <div className="flex flex-col gap-2 max-md:gap-3">
      <div className="flex flex-col">
        {FIXED.map((item) => {
          const on = reminders.some((reminder) => reminder.kind === item.kind);
          return (
            <label key={item.kind} className="switch-row cursor-pointer">
              <span>
                {item.label}
                {on && when({ kind: item.kind })}
              </span>
              <input
                type="checkbox"
                role="switch"
                className="pref-switch small-switch"
                checked={on}
                aria-checked={on}
                onChange={() => change(toggled(reminders, { kind: item.kind }))}
              />
            </label>
          );
        })}
        {reminders
          .filter((reminder) => reminder.kind === "beforeDue")
          .map((reminder) => (
            <BeforeDue
              key={reminder.minutes}
              minutes={reminder.minutes}
              when={when(reminder)}
              onRemove={() => change(toggled(reminders, reminder))}
            />
          ))}
      </div>
      <AddBefore onAdd={(minutes) => change(addBefore(reminders, minutes))} />
      {dates && <DateTimeReminders reminders={reminders} onChange={change} />}
      {reminders.length > 0 && <RingNote access={access} mode={mode} browser={browser} />}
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
      className="chip max-md:h-12 max-md:rounded-xl max-md:text-base"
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

function BeforeDue({
  minutes,
  when,
  onRemove,
}: {
  minutes: number;
  when: ReactNode;
  onRemove: () => void;
}) {
  const text = reminderText({ kind: "beforeDue", minutes });
  return (
    <div className="switch-row">
      <span>
        {text}
        {when}
      </span>
      <button
        type="button"
        className="icon-button size-7 pointer-coarse:-mr-2 pointer-coarse:size-11"
        aria-label={`Remove reminder ${text}`}
        onClick={onRemove}
      >
        <LuX aria-hidden size={16} />
      </button>
    </div>
  );
}

function AddBefore({ onAdd }: { onAdd: (minutes: number) => void }) {
  const [amount, setAmount] = useState(1);
  const [unit, setUnit] = useState<number>(60);
  return (
    <div className="flex flex-wrap items-center gap-2 max-md:grid max-md:grid-cols-[5rem_1fr]">
      <input
        type="number"
        aria-label="Reminder amount"
        className="chip w-16 max-md:h-12 max-md:w-full max-md:rounded-xl max-md:text-base"
        min={1}
        max={999}
        value={amount}
        onChange={(event) => setAmount(Math.max(1, Math.floor(Number(event.target.value) || 1)))}
      />
      <select
        aria-label="Reminder unit"
        className="chip max-md:h-12 max-md:rounded-xl max-md:text-base"
        value={unit}
        onChange={(event) => setUnit(Number(event.target.value))}
      >
        {UNITS.map((item) => (
          <option key={item.value} value={item.value}>
            {item.many} before due
          </option>
        ))}
      </select>
      <button
        type="button"
        className="chip max-md:col-span-2 max-md:h-12 max-md:justify-center max-md:rounded-full max-md:text-base max-md:font-semibold max-md:text-accent-text"
        onClick={() => onAdd(amount * unit)}
      >
        <LuPlus aria-hidden size={16} />
        Add Reminder
      </button>
    </div>
  );
}
