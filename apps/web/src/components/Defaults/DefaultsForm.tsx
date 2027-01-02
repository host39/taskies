import type { Recurrence, TaskDefaults, TimeDefault } from "@taskies/wasm";
import { fieldLimits } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { LabelPicker } from "@web/components/Pickers/LabelPicker";
import { ReminderList } from "@web/components/Reminders/RemindersEditor";
import { RepeatPicker } from "@web/components/Repeat/RepeatPicker";
import {
  PrefBlock,
  PrefButton,
  PrefChoice,
  PrefGroup,
  PrefItem,
  PrefTime,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import {
  DUE_CHOICES,
  type DueKind,
  describeDue,
  describeReminders,
  describeStart,
  MODE_CHOICES,
  START_CHOICES,
  type StartKind,
  toDue,
  toStart,
} from "@web/views/defaults";
import { maxInputCodeUnits } from "@web/views/fields";
import { pickLabels } from "@web/views/labels";
import { PRIORITIES, toPriority } from "@web/views/priority";
import { projectOptions } from "@web/views/projects";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type ReactNode, useId, useState } from "react";
import {
  LuBell,
  LuBellRing,
  LuCalendarClock,
  LuCalendarDays,
  LuClock,
  LuFlag,
  LuHash,
  LuNotebookPen,
  LuRepeat,
  LuRotateCcw,
  LuTag,
} from "react-icons/lu";

type DefaultsFormProps = {
  /** This level's own values; absent fields fall back to `base`. */
  value: TaskDefaults;
  /** What absent fields mean: the app's defaults, or the global ones for a project. */
  base: TaskDefaults;
  /** Names the fallback in the summaries and reset buttons: "app default" or "global default". */
  fallback: string;
  onChange: (next: TaskDefaults) => void;
  /** Shows the default project (global defaults only). */
  pickProject?: boolean;
};

type Key = keyof TaskDefaults;

const ICON = 24;

const TIME_CHOICES = [
  { value: "none", label: "No time" },
  { value: "at", label: "At a time" },
] as const;

/** One level's values and what they fall back to, with the helpers every row uses. */
type Kit = {
  value: TaskDefaults;
  /** The value in effect: this level's, or the fallback's. */
  pick: <K extends Key>(key: K) => TaskDefaults[K];
  /** Sets a field; `undefined` falls back again. */
  set: <K extends Key>(key: K, next: TaskDefaults[K] | undefined) => void;
  /** The value in words, marked when it comes from the level below. */
  say: (key: Key, text: string) => ReactNode;
  /** The reset button of a row this level sets. */
  reset: (key: Key, label: string) => ReactNode;
  fallback: string;
};

function toKit({ value, base, fallback, onChange }: DefaultsFormProps): Kit {
  const set = <K extends Key>(key: K, next: TaskDefaults[K] | undefined) => {
    const copy = { ...value };
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    onChange(copy);
  };
  return {
    value,
    fallback,
    set,
    pick: (key) => value[key] ?? base[key],
    say: (key, text) =>
      value[key] !== undefined ? (
        text
      ) : (
        <>
          {text}
          <span className="text-faint"> · {fallback}</span>
        </>
      ),
    reset: (key, label) =>
      value[key] === undefined ? undefined : (
        <button
          type="button"
          className="pref-icon-button"
          aria-label={`${label}: use the ${fallback}`}
          title={`Use the ${fallback}`}
          onClick={() => set(key, undefined)}
        >
          <LuRotateCcw aria-hidden size={18} />
        </button>
      ),
  };
}

/**
 * Every task default as a row in cards: the value in effect as the summary, a tap to change it,
 * and a reset button on the rows this level sets. Used by Settings (global) and each project's
 * "Project defaults".
 */
export function DefaultsForm(props: DefaultsFormProps) {
  const kit = toKit(props);
  return (
    <div className="pref-page">
      <Details kit={kit} pickProject={props.pickProject} />
      <Dates kit={kit} />
      <Ringing kit={kit} />
    </div>
  );
}

/** Project, labels, priority and the notes template. */
function Details({ kit, pickProject }: { kit: Kit; pickProject?: boolean }) {
  const { projects, labels } = useWorkspaceState();
  const { value, pick, set, say, reset, fallback } = kit;
  const chosen = pickLabels(labels, value.labels ?? []);
  const project = pick("projectId") ?? projects.find((item) => item.inbox)?.id ?? "";
  const priority = toPriority(pick("priority") ?? 4);
  return (
    <PrefGroup title="Details">
      {pickProject && (
        <PrefChoice
          icon={<LuHash aria-hidden size={ICON} />}
          title="Project"
          value={project}
          choices={projectOptions(projects).map((option) => ({
            value: option.id,
            label: option.name.trim(),
          }))}
          summary={say("projectId", projects.find((item) => item.id === project)?.name ?? "Inbox")}
          action={reset("projectId", "Project")}
          onChange={(next) => set("projectId", next)}
        />
      )}
      <LabelPicker
        selected={value.labels ?? []}
        onChange={(next) => set("labels", next)}
        trigger={(props) => (
          <PrefButton
            icon={<LuTag aria-hidden size={ICON} />}
            title="Labels"
            summary={say(
              "labels",
              chosen.length ? chosen.map((label) => label.name).join(", ") : "No labels"
            )}
            action={reset("labels", "Labels")}
            {...props}
          />
        )}
      />
      <PrefChoice
        icon={<LuFlag aria-hidden size={ICON} />}
        title="Priority"
        value={priority}
        choices={PRIORITIES.map((item) => ({ value: item.value, label: item.name }))}
        summary={say("priority", PRIORITIES.find((item) => item.value === priority)?.name ?? "")}
        action={reset("priority", "Priority")}
        onChange={(next) => set("priority", next)}
      />
      <Notes
        key={pick("notes") ?? ""}
        value={pick("notes") ?? ""}
        fallback={value.notes === undefined ? fallback : undefined}
        action={reset("notes", "Notes Template")}
        onSave={(notes) => set("notes", notes)}
      />
    </PrefGroup>
  );
}

/** Due and start dates and times, and the repeat rule. */
function Dates({ kit }: { kit: Kit }) {
  const { today } = useUi();
  const { pick, set, say, reset } = kit;
  const due = pick("due") ?? { kind: "none" };
  const start = pick("start") ?? { kind: "none" };
  const repeat = pick("recurrence");
  const recurrence: Recurrence | null = repeat?.kind === "every" ? repeat.recurrence : null;
  return (
    <PrefGroup title="Dates">
      <PrefChoice
        icon={<LuCalendarDays aria-hidden size={ICON} />}
        title="Due Date"
        value={due.kind}
        choices={DUE_CHOICES}
        summary={say("due", describeDue(due))}
        action={reset("due", "Due date")}
        onChange={(next: DueKind) => set("due", toDue(next, "days" in due ? due.days : 3))}
      />
      {due.kind === "inDays" && (
        <Days value={due.days} onChange={(days) => set("due", toDue("inDays", days))} />
      )}
      <TimeRows
        icon={<LuClock aria-hidden size={ICON} />}
        title="Due Time"
        value={pick("dueTime") ?? { kind: "none" }}
        summary={say("dueTime", timeText(pick("dueTime") ?? { kind: "none" }))}
        action={reset("dueTime", "Due time")}
        onChange={(next) => set("dueTime", next)}
      />
      <PrefChoice
        icon={<LuCalendarClock aria-hidden size={ICON} />}
        title="Start Date"
        value={start.kind}
        choices={START_CHOICES}
        summary={say("start", describeStart(start))}
        action={reset("start", "Start date")}
        onChange={(next: StartKind) =>
          set("start", toStart(next, "days" in start ? start.days : 1))
        }
      />
      {(start.kind === "inDays" || start.kind === "beforeDue") && (
        <Days value={start.days} onChange={(days) => set("start", toStart(start.kind, days))} />
      )}
      <TimeRows
        icon={<LuClock aria-hidden size={ICON} />}
        title="Start Time"
        value={pick("startTime") ?? { kind: "none" }}
        summary={say("startTime", timeText(pick("startTime") ?? { kind: "none" }))}
        action={reset("startTime", "Start time")}
        onChange={(next) => set("startTime", next)}
      />
      <RepeatPicker
        value={recurrence}
        due={null}
        today={today}
        onChange={(next) =>
          set("recurrence", next ? { kind: "every", recurrence: next } : { kind: "none" })
        }
        trigger={(props, text) => (
          <PrefButton
            icon={<LuRepeat aria-hidden size={ICON} />}
            title="Repeat"
            summary={say("recurrence", text)}
            action={reset("recurrence", "Repeat")}
            {...props}
          />
        )}
      />
    </PrefGroup>
  );
}

/** When reminders ring and how often. */
function Ringing({ kit }: { kit: Kit }) {
  const { pick, set, say, reset } = kit;
  const reminders = pick("reminders") ?? [];
  const mode = pick("reminderMode") ?? "once";
  return (
    <PrefGroup title="Reminders">
      <Reminders
        summary={say("reminders", describeReminders(reminders))}
        action={reset("reminders", "Reminders")}
      >
        <ReminderList reminders={reminders} onChange={(next) => set("reminders", next)} />
      </Reminders>
      <PrefChoice
        icon={<LuBellRing aria-hidden size={ICON} />}
        title="Ring Mode"
        value={mode}
        choices={MODE_CHOICES}
        summary={say(
          "reminderMode",
          MODE_CHOICES.find((choice) => choice.value === (pick("reminderMode") ?? "once"))?.label ??
            ""
        )}
        action={reset("reminderMode", "Ring mode")}
        onChange={(next) => set("reminderMode", next)}
      />
    </PrefGroup>
  );
}

/** The time choice in words; the time itself shows on the row under it. */
function timeText(time: TimeDefault): string {
  return TIME_CHOICES.find((choice) => choice.value === time.kind)?.label ?? "No time";
}

/** "No time" or "At a time", then the time itself on a row of its own. */
function TimeRows({
  icon,
  title,
  value,
  summary,
  action,
  onChange,
}: {
  icon: ReactNode;
  title: string;
  value: TimeDefault;
  summary: ReactNode;
  action: ReactNode;
  onChange: (next: TimeDefault) => void;
}) {
  return (
    <>
      <PrefChoice
        icon={icon}
        title={title}
        value={value.kind}
        choices={TIME_CHOICES}
        summary={summary}
        action={action}
        onChange={(next) =>
          onChange(next === "at" ? { kind: "at", time: "09:00:00" } : { kind: "none" })
        }
      />
      {value.kind === "at" && (
        <PrefTime
          icon={<span />}
          title="Time"
          value={value.time.slice(0, 5)}
          onChange={(time) => onChange({ kind: "at", time: `${time}:00` })}
        />
      )}
    </>
  );
}

/** The number of days of "In a number of days" and "Days before due", under its choice. */
function Days({ value, onChange }: { value: number; onChange: (days: number) => void }) {
  const id = useId();
  return (
    <PrefItem
      icon={<span />}
      title={<label htmlFor={id}>Number of days</label>}
      end={
        <input
          id={id}
          type="number"
          inputMode="numeric"
          className="pref-input"
          min={0}
          max={fieldLimits().defaultDays}
          value={value}
          onChange={(event) => {
            const days = Number(event.target.value);
            if (Number.isFinite(days) && days >= 0 && days <= fieldLimits().defaultDays)
              onChange(days);
          }}
        />
      }
    />
  );
}

/** The ring times in words; a tap opens them with checkboxes and "before due" offsets. */
function Reminders({
  summary,
  action,
  children,
}: {
  summary: ReactNode;
  action: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <PrefButton
        icon={<LuBell aria-hidden size={ICON} />}
        title="Reminders"
        summary={summary}
        action={action}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      />
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        label="Reminders"
        className="md:w-[min(28rem,calc(100vw-2rem))]"
      >
        <div className="flex flex-col gap-4 px-6 pt-5 pb-3">
          <h2 className="text-lg font-semibold text-fg">Reminders</h2>
          {children}
          <div className="flex justify-end">
            <button
              type="button"
              className="pref-text-button"
              data-autofocus
              onClick={() => setOpen(false)}
            >
              Done
            </button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

/** The text every new task starts with, saved when the field loses focus. */
function Notes({
  value,
  fallback,
  action,
  onSave,
}: {
  value: string;
  /** Names the level the text comes from, when this level does not set it. */
  fallback?: string;
  action: ReactNode;
  onSave: (notes: string) => void;
}) {
  const [text, setText] = useState(value);
  const id = useId();
  return (
    <PrefBlock className="gap-2 pt-3">
      <div className="flex min-h-8 items-center gap-4">
        <span className="pref-icon">
          <LuNotebookPen aria-hidden size={ICON} />
        </span>
        <label htmlFor={id} className="pref-label flex-1">
          Notes Template
          {fallback && !value && <span className="text-sm text-faint"> · {fallback}</span>}
        </label>
        {action && <span className="-my-2 -mr-2">{action}</span>}
      </div>
      <textarea
        id={id}
        className="text-field min-h-20 resize-y"
        placeholder="Text every new task starts with"
        value={text}
        maxLength={maxInputCodeUnits(fieldLimits().taskNotes)}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          if (text !== value) onSave(text);
        }}
      />
    </PrefBlock>
  );
}
