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
import { LuPause, LuPencil, LuPlay, LuPlus, LuSquare, LuTrash2 } from "react-icons/lu";

/**
 * Time tracking in the task panel: the timer first (Start, or the running clock with Pause and
 * Stop), then what is tracked against the estimate as words and a bar, the estimate field, and
 * the task's own time entries with "Log time", edit and delete.
 */
export function TimeSection({ task }: { task: Task }) {
  const workspace = useWorkspace();
  const { tasks, timeEntries } = useWorkspaceState();
  const { run } = useUi();
  const headingId = useId();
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

  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="field-label">
        Time
      </h3>
      <div className="flex flex-wrap items-center gap-2">
        <TimerButtons task={task} running={running} now={now} />
      </div>
      <p className="mt-3 text-sm text-fg">
        {total.total === 0 ? (
          <span className="text-muted">Nothing tracked yet</span>
        ) : (
          `${spentLabel(total.total)} tracked`
        )}
        {task.estimateMinutes !== undefined && (
          <span className="text-muted"> of {estimateLabel(task.estimateMinutes)} estimated</span>
        )}
        {subtasks > 0 && (
          <span className="block text-xs text-muted">
            Includes {spentLabel(subtasks)} on subtasks
          </span>
        )}
      </p>
      {task.estimateMinutes !== undefined && task.estimateMinutes > 0 && (
        <progress
          className="time-bar"
          aria-label="Tracked against the estimate"
          max={task.estimateMinutes * 60_000}
          value={Math.min(total.total, task.estimateMinutes * 60_000)}
          data-over={total.total > task.estimateMinutes * 60_000 || undefined}
        />
      )}
      <EstimateField task={task} />
      {own.length > 0 && (
        <ul aria-label="Time entries" className="mt-3">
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
        <button type="button" className="header-button mt-2 -ml-2" onClick={() => setAdding(true)}>
          <LuPlus aria-hidden size={14} />
          Log Time
        </button>
      )}
    </section>
  );
}

function TimerButtons({
  task,
  running,
  now,
}: {
  task: Task;
  running: TimeEntry | undefined;
  now: number;
}) {
  const workspace = useWorkspace();
  const { run } = useUi();
  if (!running) {
    return (
      <button
        type="button"
        className="primary-button gap-1.5"
        onClick={() => run(() => workspace.startTimer(task.id))}
      >
        <LuPlay aria-hidden size={15} />
        Start Timer
      </button>
    );
  }
  const paused = running.pausedAt !== null;
  return (
    <>
      <span className="mr-1 font-mono text-2xl tabular-nums text-accent-text">
        <span className="sr-only">{paused ? "Paused at " : "Running for "}</span>
        {clockLabel(entryDuration(running, now))}
      </span>
      {paused ? (
        <button
          type="button"
          className="secondary-button gap-1.5"
          onClick={() => run(() => workspace.resumeTimer(running.id))}
        >
          <LuPlay aria-hidden size={13} />
          Resume
        </button>
      ) : (
        <button
          type="button"
          className="secondary-button gap-1.5"
          onClick={() => run(() => workspace.pauseTimer(running.id))}
        >
          <LuPause aria-hidden size={13} />
          Pause
        </button>
      )}
      <button
        type="button"
        className="secondary-button gap-1.5"
        onClick={() => run(() => workspace.stopTimer(running.id))}
      >
        <LuSquare aria-hidden size={12} />
        Stop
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
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="text-sm text-muted">
        Estimate
      </label>
      <input
        id={id}
        className="text-field w-28 py-1"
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
      <li className="border-b border-line py-2">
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
    <li className="group/entry flex items-start gap-2 border-b border-line py-1.5 text-sm">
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
        className="icon-button size-6"
        aria-label={`Edit time entry ${span}`}
        onClick={() => setEditing(true)}
      >
        <LuPencil aria-hidden size={13} />
      </button>
      <button
        type="button"
        className="icon-button size-6 hover:text-overdue"
        aria-label={`Delete time entry ${span}`}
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
    <form onSubmit={submit} className="mt-2 space-y-2 rounded-md border border-line p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-start`} className="field-label">
            Start
          </label>
          <input
            id={`${id}-start`}
            type="datetime-local"
            className="text-field py-1"
            value={fields.start}
            onChange={set("start")}
          />
        </div>
        <div>
          <label htmlFor={`${id}-end`} className="field-label">
            {running ? "Stop at" : "End"}
          </label>
          <input
            id={`${id}-end`}
            type="datetime-local"
            className="text-field py-1"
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
            className="text-field py-1"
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
            className="text-field py-1"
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
        <button type="button" className="secondary-button py-1 text-xs" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button py-1 text-xs">
          {label}
        </button>
      </div>
    </form>
  );
}
