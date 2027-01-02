import {
  describeRecurrence,
  fieldLimits,
  parseRrule,
  type Recurrence,
  recurrencePresets,
} from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { message } from "@web/components/Shell/ui";
import { addDays } from "@web/views/dates";
import {
  type Ends,
  FREQUENCIES,
  type Frequency,
  monthlyChoices,
  type RepeatForm,
  toForm,
  toRecurrence,
  WEEKDAYS,
} from "@web/views/repeat";
import { type FormEvent, useId, useMemo, useState } from "react";

type RepeatDialogProps = {
  open: boolean;
  value: Recurrence | null;
  /** The due date the rule counts from, `YYYY-MM-DD`. */
  due: string;
  onSave: (recurrence: Recurrence) => void;
  onClose: () => void;
};

/** The custom repeat: every N units, weekdays or the monthly day, the end, and where it counts from. */
export function RepeatDialog({ open, value, due, onSave, onClose }: RepeatDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label="Custom repeat"
      className="md:w-[min(28rem,calc(100vw-2rem))]"
    >
      <Fields value={value} due={due} onSave={onSave} onClose={onClose} />
    </Dialog>
  );
}

function Fields({ value, due, onSave, onClose }: Omit<RepeatDialogProps, "open">) {
  const [form, setForm] = useState<RepeatForm>(() => toForm(value, due));
  const ids = {
    interval: useId(),
    unit: useId(),
    monthly: useId(),
    until: useId(),
    count: useId(),
  };
  const monthly = useMemo(
    () => monthlyChoices(recurrencePresets({ date: due, time: null })),
    [due]
  );
  const set = (patch: Partial<RepeatForm>) => setForm((before) => ({ ...before, ...patch }));
  const unit = FREQUENCIES.find((item) => item.value === form.frequency);

  const checked = useMemo((): { recurrence: Recurrence; summary: string } | { error: string } => {
    try {
      const draft = toRecurrence(form, due, value);
      const recurrence = { ...parseRrule(draft.rule), fromCompletion: form.fromCompletion };
      return { recurrence, summary: describeRecurrence(recurrence, { date: due, time: null }) };
    } catch (error) {
      return { error: message(error) };
    }
  }, [form, due, value]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if ("recurrence" in checked) onSave(checked.recurrence);
  };

  const ends = (kind: Ends) =>
    set({ ends: kind, until: form.until || addDays(due, 30), count: form.count || 10 });

  return (
    <form onSubmit={submit} className="space-y-4 p-5">
      <h2 className="text-base font-bold">Custom repeat</h2>
      <div className="flex items-center gap-2 text-sm max-md:text-base">
        <label htmlFor={ids.interval}>Every</label>
        <input
          id={ids.interval}
          type="number"
          min={1}
          max={fieldLimits().recurrenceNumber}
          data-autofocus
          className="text-field w-20"
          value={form.interval}
          onChange={(event) => set({ interval: Math.max(1, Number(event.target.value) || 1) })}
        />
        <label htmlFor={ids.unit} className="sr-only">
          Unit
        </label>
        <select
          id={ids.unit}
          className="text-field w-auto"
          value={form.frequency}
          onChange={(event) => set({ frequency: event.target.value as Frequency })}
        >
          {FREQUENCIES.map((item) => (
            <option key={item.value} value={item.value}>
              {form.interval === 1 ? item.one : item.many}
            </option>
          ))}
        </select>
      </div>

      {form.frequency === "WEEKLY" && (
        <fieldset>
          <legend className="field-label">On</legend>
          <div className="flex gap-1.5 max-md:justify-between">
            {WEEKDAYS.map((day) => {
              const on = form.weekdays.includes(day.code);
              return (
                <button
                  key={day.code}
                  type="button"
                  aria-pressed={on}
                  aria-label={day.name}
                  title={day.name}
                  className={`inline-flex size-9 items-center justify-center rounded-full border text-sm font-semibold transition-colors pointer-coarse:size-11 pointer-coarse:text-base ${on ? "border-accent bg-accent text-accent-fg" : "border-line text-fg hover:bg-hover"}`}
                  onClick={() =>
                    set({
                      weekdays: on
                        ? form.weekdays.filter((code) => code !== day.code)
                        : [...form.weekdays, day.code],
                    })
                  }
                >
                  {day.short}
                </button>
              );
            })}
          </div>
        </fieldset>
      )}

      {form.frequency === "MONTHLY" && (
        <div>
          <label htmlFor={ids.monthly} className="field-label">
            On
          </label>
          <select
            id={ids.monthly}
            className="text-field"
            value={form.monthly}
            onChange={(event) => set({ monthly: event.target.value })}
          >
            {!monthly.some((choice) => choice.value === form.monthly) && (
              <option value={form.monthly}>As set</option>
            )}
            {monthly.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        </div>
      )}

      <fieldset className="space-y-1.5 text-sm max-md:space-y-0 max-md:text-base">
        <legend className="field-label">Ends</legend>
        <label className="flex items-center gap-2 max-md:min-h-11 max-md:gap-3">
          <input
            type="radio"
            name="ends"
            className="accent-[var(--accent)] max-md:size-5"
            checked={form.ends === "never"}
            onChange={() => ends("never")}
          />
          Never
        </label>
        <div className="flex items-center gap-2 max-md:min-h-12 max-md:gap-3">
          <input
            id={`${ids.until}-radio`}
            type="radio"
            name="ends"
            className="accent-[var(--accent)] max-md:size-5"
            checked={form.ends === "until"}
            onChange={() => ends("until")}
          />
          <label htmlFor={`${ids.until}-radio`}>On</label>
          <label htmlFor={ids.until} className="sr-only">
            End date
          </label>
          <input
            id={ids.until}
            type="date"
            className="text-field w-auto py-1"
            disabled={form.ends !== "until"}
            value={form.until}
            onChange={(event) => set({ until: event.target.value })}
          />
        </div>
        <div className="flex items-center gap-2 max-md:min-h-12 max-md:gap-3">
          <input
            id={`${ids.count}-radio`}
            type="radio"
            name="ends"
            className="accent-[var(--accent)] max-md:size-5"
            checked={form.ends === "count"}
            onChange={() => ends("count")}
          />
          <label htmlFor={`${ids.count}-radio`}>After</label>
          <label htmlFor={ids.count} className="sr-only">
            Number of times
          </label>
          <input
            id={ids.count}
            type="number"
            min={1}
            max={fieldLimits().recurrenceNumber}
            className="text-field w-20 py-1"
            disabled={form.ends !== "count"}
            value={form.count}
            onChange={(event) => set({ count: Math.max(1, Number(event.target.value) || 1) })}
          />
          <span>{form.count === 1 ? "time" : "times"}</span>
        </div>
      </fieldset>

      <fieldset className="space-y-1.5 text-sm max-md:space-y-0 max-md:text-base">
        <legend className="field-label">Repeat from</legend>
        <label className="flex items-center gap-2 max-md:min-h-11 max-md:gap-3">
          <input
            type="radio"
            name="from"
            className="accent-[var(--accent)] max-md:size-5"
            checked={!form.fromCompletion}
            onChange={() => set({ fromCompletion: false })}
          />
          Due date
        </label>
        <label className="flex items-center gap-2 max-md:min-h-11 max-md:gap-3">
          <input
            type="radio"
            name="from"
            className="accent-[var(--accent)] max-md:size-5"
            checked={form.fromCompletion}
            onChange={() => set({ fromCompletion: true })}
          />
          Completion date
        </label>
      </fieldset>

      <p
        aria-live="polite"
        className={`rounded-md bg-hover px-3 py-2 text-sm max-md:text-base ${"error" in checked ? "text-overdue" : "text-fg"}`}
      >
        {"error" in checked ? checked.error : checked.summary}
        {(form.frequency === "MINUTELY" || form.frequency === "HOURLY") && "summary" in checked && (
          <span className="block text-xs text-muted">
            Repeats by the {unit?.one} need a due time.
          </span>
        )}
      </p>

      <div className="sheet-actions">
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={"error" in checked}>
          Save
        </button>
      </div>
    </form>
  );
}
