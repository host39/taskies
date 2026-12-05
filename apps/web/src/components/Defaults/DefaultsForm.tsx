import type { Recurrence, TaskDefaults, TimeDefault } from "@taskies/wasm";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { PriorityPicker } from "@web/components/Pickers/PriorityPicker";
import { ModeSelect, ReminderList } from "@web/components/Reminders/RemindersEditor";
import { RepeatPicker } from "@web/components/Repeat/RepeatPicker";
import { useUi } from "@web/components/Shell/ui";
import {
  DUE_CHOICES,
  type DueKind,
  START_CHOICES,
  type StartKind,
  toDue,
  toStart,
} from "@web/views/defaults";
import { projectOptions } from "@web/views/projects";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type ReactNode, useId, useState } from "react";
import { LuRotateCcw } from "react-icons/lu";

type DefaultsFormProps = {
  /** This level's own values; absent fields fall back to `base`. */
  value: TaskDefaults;
  /** What absent fields mean: the app's defaults, or the global ones for a project. */
  base: TaskDefaults;
  /** Names the fallback in the reset buttons: "app default" or "global default". */
  fallback: string;
  onChange: (next: TaskDefaults) => void;
  /** Shows the default project (global defaults only). */
  pickProject?: boolean;
};

type Key = keyof TaskDefaults;

/**
 * Every task default as a row: the value in effect, editable, and a reset button on the rows
 * this level sets. Used by Settings (global) and each project's "Project defaults".
 */
export function DefaultsForm({ value, base, fallback, onChange, pickProject }: DefaultsFormProps) {
  const { projects } = useWorkspaceState();
  const { today } = useUi();
  const id = useId();
  const set = <K extends Key>(key: K, next: TaskDefaults[K] | undefined) => {
    const copy = { ...value };
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    onChange(copy);
  };
  const pick = <K extends Key>(key: K): TaskDefaults[K] => value[key] ?? base[key];
  const row = (key: Key, label: string, editor: ReactNode, field?: string) => (
    <Row
      key={key}
      label={label}
      field={field}
      overridden={value[key] !== undefined}
      fallback={fallback}
      onReset={() => set(key, undefined)}
    >
      {editor}
    </Row>
  );

  const due = pick("due") ?? { kind: "none" };
  const start = pick("start") ?? { kind: "none" };
  const repeat = pick("recurrence");
  const recurrence: Recurrence | null = repeat?.kind === "every" ? repeat.recurrence : null;
  const reminders = pick("reminders") ?? [];

  return (
    <div className="divide-y divide-line">
      {pickProject &&
        row(
          "projectId",
          "Project",
          <select
            id={`${id}-project`}
            className="chip"
            value={pick("projectId") ?? projects.find((project) => project.inbox)?.id ?? ""}
            onChange={(event) => set("projectId", event.target.value)}
          >
            {projectOptions(projects).map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </select>,
          `${id}-project`
        )}
      {row(
        "labels",
        "Labels",
        <LabelPicker selected={value.labels ?? []} onChange={(labels) => set("labels", labels)} />
      )}
      {row(
        "priority",
        "Priority",
        <PriorityPicker value={pick("priority") ?? 4} onChange={(next) => set("priority", next)} />
      )}
      {row(
        "due",
        "Due date",
        <span className="flex flex-wrap items-center gap-2">
          <select
            id={`${id}-due`}
            className="chip"
            value={due.kind}
            onChange={(event) =>
              set("due", toDue(event.target.value as DueKind, "days" in due ? due.days : 3))
            }
          >
            {DUE_CHOICES.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
          {due.kind === "inDays" && (
            <Days
              value={due.days}
              label="Days"
              onChange={(days) => set("due", toDue("inDays", days))}
            />
          )}
        </span>,
        `${id}-due`
      )}
      {row(
        "dueTime",
        "Due time",
        <TimeField
          id={`${id}-due-time`}
          value={pick("dueTime") ?? { kind: "none" }}
          onChange={(next) => set("dueTime", next)}
        />,
        `${id}-due-time`
      )}
      {row(
        "start",
        "Start date",
        <span className="flex flex-wrap items-center gap-2">
          <select
            id={`${id}-start`}
            className="chip"
            value={start.kind}
            onChange={(event) =>
              set(
                "start",
                toStart(event.target.value as StartKind, "days" in start ? start.days : 1)
              )
            }
          >
            {START_CHOICES.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
          {(start.kind === "inDays" || start.kind === "beforeDue") && (
            <Days
              value={start.days}
              label="Days"
              onChange={(days) => set("start", toStart(start.kind, days))}
            />
          )}
        </span>,
        `${id}-start`
      )}
      {row(
        "startTime",
        "Start time",
        <TimeField
          id={`${id}-start-time`}
          value={pick("startTime") ?? { kind: "none" }}
          onChange={(next) => set("startTime", next)}
        />,
        `${id}-start-time`
      )}
      {row(
        "recurrence",
        "Repeat",
        <RepeatPicker
          value={recurrence}
          due={null}
          today={today}
          onChange={(next) =>
            set("recurrence", next ? { kind: "every", recurrence: next } : { kind: "none" })
          }
        />
      )}
      {row(
        "notes",
        "Notes template",
        <Notes
          value={pick("notes") ?? ""}
          onSave={(notes) => set("notes", notes)}
          id={`${id}-notes`}
        />,
        `${id}-notes`
      )}
      {row(
        "reminders",
        "Reminders",
        <ReminderList reminders={reminders} onChange={(next) => set("reminders", next)} />
      )}
      {row(
        "reminderMode",
        "Ring mode",
        <ModeSelect
          id={`${id}-mode`}
          value={pick("reminderMode") ?? "once"}
          onChange={(next) => set("reminderMode", next)}
        />,
        `${id}-mode`
      )}
    </div>
  );
}

type RowProps = {
  label: string;
  /** The id of the field the label names, if it is a single control. */
  field?: string;
  overridden: boolean;
  fallback: string;
  onReset: () => void;
  children: ReactNode;
};

function Row({ label, field, overridden, fallback, onReset, children }: RowProps) {
  return (
    <div className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start">
      <div className="flex w-40 shrink-0 items-center gap-1.5 pt-1">
        {field ? (
          <label htmlFor={field} className="text-sm font-medium text-fg">
            {label}
          </label>
        ) : (
          <span className="text-sm font-medium text-fg">{label}</span>
        )}
      </div>
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <div className="min-w-0 flex-1">{children}</div>
        {overridden ? (
          <button
            type="button"
            className="icon-button size-7"
            aria-label={`${label}: use the ${fallback}`}
            title={`Use the ${fallback}`}
            onClick={onReset}
          >
            <LuRotateCcw aria-hidden size={14} />
          </button>
        ) : (
          <span className="shrink-0 pt-1.5 text-xs text-faint">{fallback}</span>
        )}
      </div>
    </div>
  );
}

function TimeField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: TimeDefault;
  onChange: (next: TimeDefault) => void;
}) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <select
        id={id}
        className="chip"
        value={value.kind}
        onChange={(event) =>
          onChange(
            event.target.value === "at" ? { kind: "at", time: "09:00:00" } : { kind: "none" }
          )
        }
      >
        <option value="none">No time</option>
        <option value="at">At a time</option>
      </select>
      {value.kind === "at" && (
        <input
          type="time"
          aria-label="Time"
          className="chip"
          value={value.time.slice(0, 5)}
          onChange={(event) => {
            if (event.target.value) onChange({ kind: "at", time: `${event.target.value}:00` });
          }}
        />
      )}
    </span>
  );
}

function Days({
  value,
  label,
  onChange,
}: {
  value: number;
  label: string;
  onChange: (days: number) => void;
}) {
  return (
    <input
      type="number"
      aria-label={label}
      className="chip w-20"
      min={0}
      max={3650}
      value={value}
      onChange={(event) => {
        const days = Number(event.target.value);
        if (Number.isFinite(days) && days >= 0 && days <= 3650) onChange(days);
      }}
    />
  );
}

function Notes({
  id,
  value,
  onSave,
}: {
  id: string;
  value: string;
  onSave: (notes: string) => void;
}) {
  const [text, setText] = useState(value);
  return (
    <textarea
      id={id}
      className="text-field min-h-16 resize-y"
      placeholder="Text every new task starts with"
      value={text}
      maxLength={2000}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => {
        if (text !== value) onSave(text);
      }}
    />
  );
}
