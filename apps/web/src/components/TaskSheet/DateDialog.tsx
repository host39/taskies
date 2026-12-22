import type { Due } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { addDays, shortTime } from "@web/views/dates";
import { type FormEvent, useId, useState } from "react";

type DateDialogProps = {
  open: boolean;
  /** The dialog's heading and name: "Due date", "Start date". */
  label: string;
  value: Due | null;
  /** Leaves out the time and "No Date" (moving several tasks to a day). */
  dateOnly?: boolean;
  /** The chosen date and time, or `null` for no date. */
  onSave: (value: Due | null) => void;
  onClose: () => void;
};

/** A date and time picker with shortcuts (Today, Tomorrow, Next Week, No Date). */
export function DateDialog({ open, onClose, ...props }: DateDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={props.label}
      className="md:w-[min(24rem,calc(100vw-2rem))]"
    >
      <Fields {...props} onClose={onClose} />
    </Dialog>
  );
}

function Fields({
  label,
  value,
  dateOnly = false,
  onSave,
  onClose,
}: Omit<DateDialogProps, "open">) {
  const { today } = useUi();
  const [date, setDate] = useState(value?.date ?? "");
  const [time, setTime] = useState(value?.time ? shortTime(value.time) : "");
  const ids = { date: useId(), time: useId() };
  const choices = [
    { name: "Today", date: today },
    { name: "Tomorrow", date: addDays(today, 1) },
    { name: "Next Week", date: addDays(today, 7) },
    ...(dateOnly ? [] : [{ name: "No Date", date: "" }]),
  ];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave(date ? { date, time: time ? `${time}:00` : null } : null);
  };

  return (
    <form onSubmit={submit} className="flex flex-col pt-4 pb-3">
      <h2 className="px-5 pb-2 text-lg font-semibold text-fg">{label}</h2>
      <div className="grid grid-cols-2 border-y border-line py-1">
        {choices.map((choice) => (
          <button
            key={choice.name}
            type="button"
            className="sheet-choice"
            aria-pressed={date === choice.date}
            onClick={() => setDate(choice.date)}
          >
            {choice.name}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3 px-5 pt-4">
        <div>
          <label htmlFor={ids.date} className="field-label">
            Date
          </label>
          <input
            id={ids.date}
            type="date"
            className="text-field text-base"
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </div>
        {!dateOnly && (
          <div>
            <label htmlFor={ids.time} className="field-label">
              Time
            </label>
            <input
              id={ids.time}
              type="time"
              className="text-field text-base"
              disabled={!date}
              value={time}
              onChange={(event) => setTime(event.target.value)}
            />
          </div>
        )}
      </div>
      <div className="sheet-actions px-5 pt-4">
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="primary-button" data-autofocus>
          Done
        </button>
      </div>
    </form>
  );
}
