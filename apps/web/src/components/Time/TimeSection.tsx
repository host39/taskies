import {
  type EntryPatch,
  entryDuration,
  fieldLimits,
  type NewEntry,
  parseDuration,
  type Task,
  type TimeEntry,
  timeTotals,
} from "@taskies/wasm";
import { message, useUi } from "@web/components/Shell/ui";
import { DraftNotice } from "@web/components/TaskDetail/DraftNotice";
import { useTaskDraft } from "@web/components/TaskDetail/draft";
import { useNow } from "@web/components/Time/useNow";
import { shortDate } from "@web/views/dates";
import { maxInputCodeUnits } from "@web/views/fields";
import {
  clockLabel,
  estimateLabel,
  inputTime,
  readInputTime,
  runningEntry,
  spentLabel,
} from "@web/views/time";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  LuChevronDown,
  LuPause,
  LuPencil,
  LuPlay,
  LuPlus,
  LuSquare,
  LuTimer,
  LuTrash2,
} from "react-icons/lu";

export function TimeSection({ task }: { task: Task }) {
  const workspace = useWorkspace();
  const { tasks, timeEntries } = useWorkspaceState();
  const { run } = useUi();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [adding, setAdding] = useState(false);
  const running = runningEntry(timeEntries, task.id);
  const now = useNow(running !== undefined && running.pausedAt === null);
  const own = timeEntries
    .filter((entry) => entry.taskId === task.id)
    .sort((a, b) => b.startedAt - a.startedAt);
  const total = useMemo(
    () => timeTotals(tasks, timeEntries, now)[task.id] ?? { own: 0, total: 0 },
    [tasks, timeEntries, now, task.id]
  );
  const subtasks = total.total - total.own;
  const estimate = task.estimateMinutes;
  const limit = (estimate ?? 0) * 60_000;
  const over = limit > 0 && total.total > limit;
  const paused = running?.pausedAt != null;

  return (
    <section aria-label="Time Tracking">
      <div className="sheet-row">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center self-stretch text-left"
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-label="Time Details"
          aria-describedby={`${detailsId}-summary`}
          onClick={() => {
            setExpanded(!expanded);
            setAdding(false);
          }}
        >
          <span className="sheet-icon">
            <LuTimer aria-hidden size={18} />
          </span>
          <span aria-hidden className="sheet-label">
            Time Tracked
          </span>
          <span id={`${detailsId}-summary`} className="sheet-field">
            <span className={over ? "text-overdue" : undefined}>
              {spentLabel(total.total)}
              {estimate !== undefined && ` of ${estimateLabel(estimate)}`}
              {over && <span className="sr-only">, over estimate</span>}
            </span>
            {running && (
              <span className="text-xs tabular-nums text-accent-text">
                <span className="sr-only">{paused ? "Paused at " : "Running for "}</span>
                {clockLabel(entryDuration(running, now))}
              </span>
            )}
            {limit > 0 && (
              <progress
                className="time-progress"
                aria-label="Tracked Time Against Estimate"
                max={limit}
                value={Math.min(total.total, limit)}
                data-over={over || undefined}
              />
            )}
          </span>
          <LuChevronDown
            aria-hidden
            size={14}
            className={`mr-2 shrink-0 text-muted transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
        <TimerButtons task={task} running={running} />
      </div>
      <div id={detailsId} hidden={!expanded}>
        {expanded && (
          <div className="space-y-3 border-b border-line py-3">
            {subtasks > 0 && (
              <p className="text-sm text-muted">Includes {spentLabel(subtasks)} on subtasks</p>
            )}
            <EstimateField task={task} />
            {own.length > 0 && (
              <ul aria-label="Time Entries" className="divide-y divide-line">
                {own.map((entry) => (
                  <EntryRow key={entry.id} entry={entry} now={now} />
                ))}
              </ul>
            )}
            {adding ? (
              <EntryForm
                label="Log Time"
                initial={{
                  start: inputTime(Date.now() - 30 * 60_000),
                  end: "",
                  duration: "30m",
                  note: "",
                }}
                onCancel={() => setAdding(false)}
                onSave={async (fields) => {
                  const input: NewEntry = { taskId: task.id, ...fields };
                  if (await run(() => workspace.addEntry(input))) setAdding(false);
                }}
              />
            ) : (
              <button
                type="button"
                className="secondary-button gap-1.5"
                onClick={() => setAdding(true)}
              >
                <LuPlus aria-hidden size={14} />
                Log Time
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function TimerButtons({ task, running }: { task: Task; running: TimeEntry | undefined }) {
  const workspace = useWorkspace();
  const { run } = useUi();
  if (!running) {
    return (
      <button
        type="button"
        className="outline-button h-7 px-2.5 text-xs max-md:hidden"
        onClick={() => run(() => workspace.startTimer(task.id))}
      >
        <LuPlay aria-hidden size={12} />
        Start Timer
      </button>
    );
  }
  const paused = running.pausedAt !== null;
  const label = paused ? "Resume Timer" : "Pause Timer";
  const Icon = paused ? LuPlay : LuPause;
  return (
    <>
      <button
        type="button"
        className="icon-button"
        aria-label={label}
        title={label}
        onClick={() =>
          run(() => (paused ? workspace.resumeTimer(running.id) : workspace.pauseTimer(running.id)))
        }
      >
        <Icon aria-hidden size={18} />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Stop Timer"
        title="Stop Timer"
        onClick={() => run(() => workspace.stopTimer(running.id))}
      >
        <LuSquare aria-hidden size={18} />
      </button>
    </>
  );
}

function EstimateField({ task }: { task: Task }) {
  const draft = useTaskDraft(task, "estimateMinutes");
  const id = useId();
  return (
    <div className="max-w-xs">
      <label htmlFor={id} className="field-label">
        Estimate
      </label>
      <input
        id={id}
        className="text-field"
        placeholder="1h 30m"
        value={draft.value}
        readOnly={draft.readOnly}
        aria-invalid={draft.error !== null}
        aria-describedby={draft.error ? `${id}-error` : undefined}
        onChange={(event) => draft.set(event.target.value)}
        onBlur={draft.save}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
      <DraftNotice draft={draft} id={`${id}-error`} />
    </div>
  );
}

function EntryRow({ entry, now }: { entry: TimeEntry; now: number }) {
  const workspace = useWorkspace();
  const { run, today } = useUi();
  const [editing, setEditing] = useState(false);
  const running = entry.endedAt === null;
  const start = new Date(entry.startedAt);
  const time = (date: Date) =>
    date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const span = `${shortDate(inputTime(entry.startedAt).slice(0, 10), today)} ${time(start)} to ${
    entry.endedAt === null ? "now" : time(new Date(entry.endedAt))
  }`;

  if (editing) {
    return (
      <li className="py-2">
        <EntryForm
          label="Save"
          running={running}
          initial={{
            start: inputTime(entry.startedAt),
            end: entry.endedAt === null ? "" : inputTime(entry.endedAt),
            duration: "",
            note: entry.note,
          }}
          onCancel={() => setEditing(false)}
          onSave={async (fields) => {
            // The fields show whole minutes: a time left as it was keeps its seconds and pause.
            const same = (value: number | undefined, stored: number | null) =>
              value !== undefined && stored !== null && inputTime(value) === inputTime(stored);
            const patch: EntryPatch = { ...fields };
            if (same(patch.startedAt, entry.startedAt)) delete patch.startedAt;
            if (same(patch.endedAt, entry.endedAt)) delete patch.endedAt;
            if (await run(() => workspace.updateEntry(entry.id, patch))) setEditing(false);
          }}
        />
      </li>
    );
  }

  return (
    <li className="flex items-center gap-2 py-1.5 text-sm">
      <span className="min-w-0 flex-1">
        <span className="block text-fg">{span}</span>
        {entry.note && <span className="block truncate text-xs text-muted">{entry.note}</span>}
      </span>
      <span className="font-mono text-xs leading-5 tabular-nums text-muted">
        {running
          ? `${entry.pausedAt === null ? "Running" : "Paused"} ${clockLabel(entryDuration(entry, now))}`
          : spentLabel(entryDuration(entry, now))}
      </span>
      <button
        type="button"
        className="icon-button"
        aria-label={`Edit Time Entry ${span}`}
        onClick={() => setEditing(true)}
      >
        <LuPencil aria-hidden size={13} />
      </button>
      <button
        type="button"
        className="icon-button hover:text-overdue"
        aria-label={`Delete Time Entry ${span}`}
        onClick={() => run(() => workspace.deleteEntry(entry.id))}
      >
        <LuTrash2 aria-hidden size={13} />
      </button>
    </li>
  );
}

type Fields = { start: string; end: string; duration: string; note: string };
type Saved = { startedAt: number; endedAt?: number; minutes?: number; note: string };

/**
 * Start, end or duration, and a note. The domain checks the times (end after start, at most a
 * day, not in the future); its message shows in the error toast. A running entry has no end
 * field to fill unless the user wants to stop it there.
 */
function EntryForm({
  label,
  initial,
  running = false,
  onSave,
  onCancel,
}: {
  label: string;
  initial: Fields;
  running?: boolean;
  onSave: (fields: Saved) => void;
  onCancel: () => void;
}) {
  const [fields, setFields] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const set = (key: keyof Fields) => (event: { target: { value: string } }) =>
    setFields((before) => ({ ...before, [key]: event.target.value }));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const startedAt = readInputTime(fields.start);
    if (startedAt === null) {
      setError("Enter a start time.");
      return;
    }
    const saved: Saved = { startedAt, note: fields.note };
    const endedAt = readInputTime(fields.end);
    if (endedAt !== null) saved.endedAt = endedAt;
    if (fields.duration.trim()) {
      try {
        saved.minutes = parseDuration(fields.duration);
      } catch (failure) {
        setError(message(failure).replace(/^duration: /, ""));
        return;
      }
    }
    if (!running && saved.endedAt === undefined && saved.minutes === undefined) {
      setError("Enter an end time or a duration.");
      return;
    }
    setError(null);
    onSave(saved);
  };

  return (
    <form onSubmit={submit} className="space-y-2 rounded-md border border-line p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-start`} className="field-label">
            Start
          </label>
          <input
            id={`${id}-start`}
            type="datetime-local"
            className="text-field min-w-0"
            value={fields.start}
            onChange={set("start")}
          />
        </div>
        <div>
          <label htmlFor={`${id}-end`} className="field-label">
            {running ? "Stop At" : "End"}
          </label>
          <input
            id={`${id}-end`}
            type="datetime-local"
            className="text-field min-w-0"
            value={fields.end}
            onChange={set("end")}
          />
        </div>
        <div>
          <label htmlFor={`${id}-duration`} className="field-label">
            Or Duration
          </label>
          <input
            id={`${id}-duration`}
            className="text-field min-w-0"
            placeholder="45m, 1h 30m, 1:30"
            value={fields.duration}
            onChange={set("duration")}
          />
        </div>
        <div>
          <label htmlFor={`${id}-note`} className="field-label">
            Note
          </label>
          <input
            id={`${id}-note`}
            className="text-field min-w-0"
            maxLength={maxInputCodeUnits(fieldLimits().timeEntryNote)}
            value={fields.note}
            onChange={set("note")}
          />
        </div>
      </div>
      {error && (
        <p role="alert" className="text-xs text-overdue">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button">
          {label}
        </button>
      </div>
    </form>
  );
}
