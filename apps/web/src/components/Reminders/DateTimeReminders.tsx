import type { Reminder } from "@taskies/wasm";
import {
  describeReminder,
  isScheduledReminder,
  type ScheduledReminder,
  sameReminder,
  splitMinutes,
  UNITS,
} from "@web/views/defaults";
import { useEffect, useId, useRef, useState } from "react";
import { LuCalendarPlus, LuPencil, LuX } from "react-icons/lu";

const MAX_INTERVAL_MINUTES = 2 ** 32 - 1;

type Props = { reminders: Reminder[]; onChange: (reminders: Reminder[]) => void };

/** A task can have several reminders with their own date and time. */
export function DateTimeReminders({ reminders, onChange }: Props) {
  const id = useId();
  const [editing, setEditing] = useState<ScheduledReminder | "new" | null>(null);
  const [value, setValue] = useState("");
  const [amount, setAmount] = useState("1");
  const [unit, setUnit] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const scheduled = reminders.filter(isScheduledReminder);
  const at = value.length === 16 ? `${value}:00` : value;
  const minutes = Number(amount) * unit;
  const next: ScheduledReminder = unit
    ? { kind: "interval", at, minutes }
    : { kind: "atDateTime", at };
  const duplicate = scheduled.some(
    (reminder) =>
      !(typeof editing === "object" && editing && sameReminder(reminder, editing)) &&
      sameReminder(reminder, next)
  );
  const validDate = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(at);
  const validInterval =
    !unit || (Number.isSafeInteger(minutes) && minutes > 0 && minutes <= MAX_INTERVAL_MINUTES);
  const valid = validDate && validInterval;

  useEffect(() => {
    if (editing !== null) field.current?.focus();
  }, [editing]);

  const edit = (original: ScheduledReminder | "new") => {
    setEditing(original);
    setValue(original === "new" ? "" : original.at);
    const interval =
      original !== "new" && original.kind === "interval"
        ? splitMinutes(original.minutes)
        : undefined;
    setAmount(String(interval?.amount ?? 1));
    setUnit(interval?.unit ?? 0);
  };
  const save = () => {
    if (!editing || !valid || duplicate) return;
    onChange(
      editing === "new"
        ? [...reminders, next]
        : reminders.map((reminder) => (sameReminder(reminder, editing) ? next : reminder))
    );
    setEditing(null);
  };

  return (
    <div className="flex flex-col gap-2">
      {scheduled.map((reminder) => {
        const label = describeReminder(reminder);
        return (
          <div
            className="switch-row"
            key={`${reminder.kind}:${reminder.at}:${reminder.kind === "interval" ? reminder.minutes : ""}`}
          >
            <span>{label}</span>
            <div className="flex items-center">
              <button
                type="button"
                className="icon-button size-7 pointer-coarse:size-11"
                aria-label={`Edit Reminder for ${label}`}
                onClick={() => edit(reminder)}
              >
                <LuPencil aria-hidden size={16} />
              </button>
              <button
                type="button"
                className="icon-button size-7 pointer-coarse:-mr-2 pointer-coarse:size-11"
                aria-label={`Remove Reminder for ${label}`}
                onClick={() => {
                  if (editing && editing !== "new" && sameReminder(reminder, editing))
                    setEditing(null);
                  onChange(reminders.filter((entry) => !sameReminder(reminder, entry)));
                }}
              >
                <LuX aria-hidden size={16} />
              </button>
            </div>
          </div>
        );
      })}
      {editing === null ? (
        <button
          type="button"
          className="chip self-start max-md:h-12 max-md:rounded-xl max-md:text-base"
          onClick={() => edit("new")}
        >
          <LuCalendarPlus aria-hidden size={16} />
          Add Date and Time
        </button>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <label htmlFor={id} className="text-sm text-muted max-md:text-base">
            Reminder Date and Time
          </label>
          <input
            id={id}
            ref={field}
            className="chip w-full min-w-0 max-md:h-12 max-md:rounded-xl max-md:text-base"
            type="datetime-local"
            step={editing !== "new" && !editing.at.endsWith(":00") ? 1 : 60}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                save();
              }
            }}
          />
          <label htmlFor={`${id}-repeat`} className="text-sm text-muted max-md:text-base">
            Repeat Every
          </label>
          <div className="flex w-full gap-2">
            {unit > 0 && (
              <input
                aria-label="Repeat Amount"
                className="chip w-20 max-md:h-12 max-md:rounded-xl max-md:text-base"
                type="number"
                min={1}
                max={Math.floor(MAX_INTERVAL_MINUTES / unit)}
                step={1}
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
            )}
            <select
              id={`${id}-repeat`}
              className="chip flex-1 max-md:h-12 max-md:rounded-xl max-md:text-base"
              value={unit}
              onChange={(event) => setUnit(Number(event.target.value))}
            >
              <option value={0}>Does Not Repeat</option>
              {UNITS.map(({ value, many }) => (
                <option key={value} value={value}>
                  {many[0].toUpperCase() + many.slice(1)}
                </option>
              ))}
            </select>
          </div>
          {duplicate && <p className="text-sm text-muted">This reminder is already set.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="chip max-md:h-11" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="chip max-md:h-11"
              disabled={!valid || duplicate}
              onClick={save}
            >
              {editing === "new" ? "Add Scheduled Reminder" : "Save Reminder"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
