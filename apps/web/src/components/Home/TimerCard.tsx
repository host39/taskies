import { entryDuration, type Task, type TimeEntry } from "@taskies/wasm";
import { moveFocus } from "@web/components/Menu/Menu";
import { Popover } from "@web/components/Popover/Popover";
import { useUi } from "@web/components/Shell/ui";
import { useNow } from "@web/components/Time/useNow";
import { localDate } from "@web/views/dates";
import { todaySections } from "@web/views/select";
import { spentLabel, wideClock } from "@web/views/time";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import { LuPlay, LuSquare } from "react-icons/lu";

/** Tasks the switch menu offers. */
const CHOICES = 8;

/** The time a task got today before its running timer. */
function earlier(entries: TimeEntry[], running: TimeEntry, today: string, now: number): number {
  return entries
    .filter(
      (entry) =>
        entry.id !== running.id &&
        entry.taskId === running.taskId &&
        localDate(new Date(entry.startedAt)) === today
    )
    .reduce((sum, entry) => sum + entryDuration(entry, now), 0);
}

/** Home's timer: the running clock and its task, stop, and starting one on another task. */
export function TimerCard() {
  const workspace = useWorkspace();
  const { tasks, projects, timeEntries } = useWorkspaceState();
  const { run, today, openTask } = useUi();
  const running = useMemo(
    () => timeEntries.filter((entry) => entry.endedAt === null).at(-1),
    [timeEntries]
  );
  const runningTaskId = running?.taskId;
  const paused = running !== undefined && running.pausedAt !== null;
  const now = useNow(running !== undefined && !paused);
  const task = useMemo(
    () => tasks.find((item) => item.id === runningTaskId),
    [tasks, runningTaskId]
  );
  const project = projects.find((item) => item.id === task?.projectId);
  const before = running ? earlier(timeEntries, running, today, now) : 0;
  const choices = useMemo(() => {
    const { overdue, today: due } = todaySections(tasks, today);
    return [...due, ...overdue].filter((item) => item.id !== runningTaskId).slice(0, CHOICES);
  }, [tasks, today, runningTaskId]);

  return (
    <section aria-label="Timer" className="side-card">
      <header>
        <h2>Timer</h2>
        {running && (
          <span className="tag" data-tone={paused ? undefined : "ok"}>
            {paused ? "Paused" : "Running"}
          </span>
        )}
      </header>
      <p className={`mt-1 text-3xl font-bold tabular-nums ${running ? "" : "text-faint"}`}>
        {wideClock(running ? entryDuration(running, now) : 0)}
      </p>
      {running && (
        <>
          <button
            type="button"
            className="block max-w-full truncate rounded-sm text-left text-[0.8125rem] hover:underline"
            disabled={!task}
            onClick={() => task && openTask(task.id)}
          >
            {task?.title ?? "Deleted task"}
          </button>
          <p className="text-xs text-muted">
            {[project?.name, before > 0 && `${spentLabel(before)} Earlier Today`]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </>
      )}
      <div className="mt-2.5 flex gap-2">
        {running && (
          <button
            type="button"
            className="outline-button"
            onClick={() => run(() => workspace.stopTimer(running.id))}
          >
            <LuSquare aria-hidden size={12} />
            Stop
          </button>
        )}
        {(choices.length > 0 || !running) && (
          <Switcher
            label={running ? "Switch Task" : "Start Timer"}
            choices={choices}
            onPick={(id) => run(() => workspace.startTimer(id))}
          />
        )}
      </div>
    </section>
  );
}

function Switcher({
  label,
  choices,
  onPick,
}: {
  label: string;
  choices: Task[];
  onPick: (id: string) => void;
}) {
  return (
    <Popover
      role="menu"
      label={label}
      align="start"
      className="w-64 py-1"
      trigger={(props) => (
        <button
          type="button"
          className="outline-button"
          disabled={choices.length === 0}
          title={choices.length === 0 ? "No tasks due today" : undefined}
          {...props}
        >
          {label}
        </button>
      )}
    >
      {(close) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the items
        <div onKeyDown={moveFocus}>
          {choices.map((task) => (
            <button
              key={task.id}
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                close();
                onPick(task.id);
              }}
            >
              <LuPlay aria-hidden size={13} className="shrink-0 text-muted" />
              <span className="truncate">{task.title}</span>
            </button>
          ))}
        </div>
      )}
    </Popover>
  );
}
