import type { Reminder } from "@taskies/wasm";
import { describeReminder, sameReminder } from "@web/views/defaults";
import { useEffect, useId, useRef, useState } from "react";
import { LuCalendarPlus, LuPencil, LuX } from "react-icons/lu";

type Props = { reminders: Reminder[]; onChange: (reminders: Reminder[]) => void };

/** A task can have several reminders with their own date and time. */
export function DateTimeReminders({ reminders, onChange }: Props) {
  const id = useId();
  const [editing, setEditing] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const scheduled = reminders.filter((reminder) => reminder.kind === "atDateTime");
  const at = value.length === 16 ? `${value}:00` : value;
  const next = { kind: "atDateTime", at } as const;
  const duplicate = scheduled.some(
    (reminder) => reminder.at !== editing && sameReminder(reminder, next)
  );
  const valid = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(at);

  useEffect(() => {
    if (editing !== null) field.current?.focus();
  }, [editing]);

  const edit = (start: string) => {
    setEditing(start);
    setValue(start);
  };
  const save = () => {
    if (!valid || duplicate) return;
    onChange(
      editing
        ? reminders.map((reminder) =>
            reminder.kind === "atDateTime" && reminder.at === editing ? next : reminder
          )
        : [...reminders, next]
    );
    setEditing(null);
  };

  return (
    <div className="flex flex-col gap-2">
      {scheduled.map((reminder) => {
        const label = describeReminder(reminder);
        return (
          <div className="switch-row" key={reminder.at}>
            <span>{label}</span>
            <div className="flex items-center">
              <button
                type="button"
                className="icon-button size-7 pointer-coarse:size-11"
                aria-label={`Edit Reminder for ${label}`}
                onClick={() => edit(reminder.at)}
              >
                <LuPencil aria-hidden size={16} />
              </button>
              <button
                type="button"
                className="icon-button size-7 pointer-coarse:-mr-2 pointer-coarse:size-11"
                aria-label={`Remove Reminder for ${label}`}
                onClick={() => {
                  if (reminder.at === editing) setEditing(null);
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
          onClick={() => edit("")}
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
            step={editing && !editing.endsWith(":00") ? 1 : 60}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                save();
              }
            }}
          />
          {duplicate && (
            <p className="text-sm text-muted">There’s already a reminder at that time.</p>
          )}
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
              {editing ? "Save Reminder" : "Add Scheduled Reminder"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
