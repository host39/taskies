import {
  type EntryPatch,
  entryDuration,
  type NewEntry,
  parseDuration,
  type Task,
  type TimeEntry,
  timeTotals,
} from "@taskies/wasm";
import { message, useUi } from "@web/components/Shell/ui";
import { useNow } from "@web/components/Time/useNow";
import { shortDate } from "@web/views/dates";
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
    <section aria-label="Time Tracking" className="time-section rounded-xl border border-line">
      <div className="flex items-center gap-2 pr-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center text-left transition-colors hover:bg-hover"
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
            <LuTimer aria-hidden size={24} />
          </span>
          <span id={`${detailsId}-summary`} className="sheet-field gap-0 py-1 pr-1 leading-5">
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="truncate text-sm font-medium text-fg">Time Tracking</span>
              {running && (
                <span className="shrink-0 tabular-nums text-accent-text">
                  <span className="sr-only">{paused ? "Paused at " : "Running for "}</span>
                  {clockLabel(entryDuration(running, now))}
                </span>
              )}
            </span>
            <span className={`truncate ${over ? "text-overdue" : "text-muted"}`}>
              {spentLabel(total.total)}
              {estimate !== undefined && ` of ${estimateLabel(estimate)}`}
              {over && <span className="sr-only">, over estimate</span>}
            </span>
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
            size={16}
            className={`mr-1 shrink-0 text-muted ${expanded ? "rotate-180" : ""}`}
          />
        </button>
        <TimerButtons task={task} running={running} />
      </div>
      <div id={detailsId} hidden={!expanded}>
        {expanded && (
          <div className="space-y-3 border-t border-line px-4 py-3">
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
        className="icon-button"
        aria-label="Start Timer"
        title="Start Timer"
        onClick={() => run(() => workspace.startTimer(task.id))}
      >
        <LuPlay aria-hidden size={18} />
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

/** Minutes in a typed duration, `null` for an empty field, or the domain's message. */
function readEstimate(text: string): { minutes: number | null } | { error: string } {
  const value = text.trim();
  if (!value) return { minutes: null };
  try {
    return { minutes: parseDuration(value) };
  } catch (failure) {
    return { error: message(failure).replace(/^duration: /, "") };
  }
}

/** The estimate as typed ("1h 30m", "45m", "1:30"); empty clears it. */
function EstimateField({ task }: { task: Task }) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const id = useId();
  const stored = task.estimateMinutes === undefined ? "" : estimateLabel(task.estimateMinutes);
  const [text, setText] = useState(stored);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const read = readEstimate(text);
    if ("error" in read) {
      setError(read.error);
      return;
    }
    setError(null);
    const { minutes } = read;
    const shown = minutes === null ? "" : estimateLabel(minutes);
    if (minutes === (task.estimateMinutes ?? null)) {
      setText(shown);
      return;
    }
    if (await run(() => workspace.updateTask(task.id, { estimateMinutes: minutes }))) {
      setText(shown);
    }
  };

  return (
    <div className="max-w-xs">
      <label htmlFor={id} className="field-label">
        Estimate
      </label>
      <input
        id={id}
        className="text-field"
        placeholder="1h 30m"
        value={text}
        aria-invalid={error !== null}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => setText(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
      {error && (
        <span id={`${id}-error`} className="text-xs text-overdue">
          {error}
        </span>
      )}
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
            maxLength={1000}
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
