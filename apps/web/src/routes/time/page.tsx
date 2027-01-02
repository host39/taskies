import { entryDuration, timeCsv, timePeriod, timeSummary } from "@taskies/wasm";
import { useViewDetails } from "@web/assistant/view";
import { download } from "@web/components/Backup/backup";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { useNow } from "@web/components/Time/useNow";
import { EmptyState } from "@web/components/View/EmptyState";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { WEEK_START } from "@web/views/calendar";
import { addDays, shortDate, utcOffset } from "@web/views/dates";
import {
  clockLabel,
  csvName,
  GROUPS,
  hoursLabel,
  PERIODS,
  rangeTitle,
  shift,
  spentLabel,
} from "@web/views/time";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import {
  LuChevronLeft,
  LuChevronRight,
  LuDownload,
  LuPause,
  LuPlay,
  LuSquare,
} from "react-icons/lu";
import { useSearchParams } from "react-router-dom";

const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });

/** Time reports (#17): a day, week or month, by task, project or label, with a CSV download. */
export default function TimePage() {
  const { tasks, projects, labels, timeEntries } = useWorkspaceState();
  const { today } = useUi();
  const [params, setParams] = useSearchParams();
  const period = PERIODS.find(({ value }) => value === params.get("period"))?.value ?? "week";
  const by = GROUPS.find(({ value }) => value === params.get("group"))?.value ?? "task";
  const date = params.get("date");
  const anchor =
    date && /^\d{4}-\d{2}-\d{2}$/.test(date) && addDays(date, 0) === date ? date : today;
  const select = (patch: Partial<{ period: typeof period; group: typeof by; date: string }>) => {
    const next = new URLSearchParams(params);
    next.set("period", patch.period ?? period);
    next.set("group", patch.group ?? by);
    next.set("date", patch.date ?? anchor);
    setParams(next, { preventScrollReset: true });
  };
  const timers = timeEntries.filter((entry) => entry.endedAt === null);
  const now = useNow(timers.some((entry) => entry.pausedAt === null));
  // Reports move on with running timers once a minute; the timers themselves tick each second.
  const minute = Math.floor(now / 60_000) * 60_000;

  const range = useMemo(() => timePeriod(period, anchor, WEEK_START), [period, anchor]);
  useViewDetails(
    useMemo(
      () => ({
        page: "Time",
        period,
        from: range.from,
        to: range.to,
        groupBy: by,
      }),
      [period, range, by]
    )
  );
  const scope = useMemo(
    () => ({ ...range, offsetMinutes: utcOffset(new Date(minute)), now: minute }),
    [range, minute]
  );
  const summary = useMemo(
    () => timeSummary(tasks, timeEntries, by, scope),
    [tasks, timeEntries, by, scope]
  );

  const name = (key: string): string => {
    if (by === "task") return tasks.find((task) => task.id === key)?.title ?? "Deleted task";
    if (by === "project") {
      const project = projects.find((item) => item.id === key);
      return project ? project.name : "Deleted project";
    }
    if (!key) return "No label";
    return labels.find((label) => label.id === key)?.name ?? "Deleted label";
  };

  const exportCsv = () => {
    const text = timeCsv({ tasks, projects, labels, timeEntries }, { ...scope, now: Date.now() });
    // A byte order mark lets spreadsheet apps read the file as UTF-8.
    download(new TextEncoder().encode(`﻿${text}`), csvName(range.from, range.to), "text/csv");
  };

  const max = Math.max(1, ...summary.days);
  const groupLabel = GROUPS.find((item) => item.value === by)?.label ?? "Task";

  return (
    <div className="pb-16">
      <PageTitle page="Time" />
      <ViewHeader
        title="Time"
        subtitle={rangeTitle(period, anchor, range, today)}
        actions={
          <button type="button" className="header-button" onClick={exportCsv}>
            <LuDownload aria-hidden size={14} />
            Download CSV
          </button>
        }
      />
      {timers.length > 0 && <Running now={now} />}
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-5 gap-y-3">
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="icon-button"
            aria-label={`Previous ${period}`}
            onClick={() => select({ date: shift(period, anchor, -1) })}
          >
            <LuChevronLeft aria-hidden size={18} />
          </button>
          <button
            type="button"
            className="secondary-button py-1 text-xs pointer-coarse:text-sm"
            onClick={() => select({ date: today })}
          >
            Today
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={`Next ${period}`}
            onClick={() => select({ date: shift(period, anchor, 1) })}
          >
            <LuChevronRight aria-hidden size={18} />
          </button>
        </div>
        <div className="flex flex-wrap items-end gap-3 max-sm:w-full">
          <fieldset className="flex-1">
            <legend className="field-label">Period</legend>
            <div className="segments max-md:flex">
              {PERIODS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className="segment max-md:flex-1"
                  aria-pressed={period === item.value}
                  onClick={() => select({ period: item.value })}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="flex-1">
            <legend className="field-label">Group By</legend>
            <div className="segments max-md:flex">
              {GROUPS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className="segment max-md:flex-1"
                  aria-pressed={by === item.value}
                  onClick={() => select({ group: item.value })}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </fieldset>
        </div>
      </div>

      <section
        aria-label="Time Logged"
        className="mb-5 rounded-xl border border-line bg-raised p-4"
      >
        <p className="text-sm text-muted">Time Logged</p>
        <p className="mt-0.5 text-2xl font-semibold tabular-nums text-fg">
          {spentLabel(summary.total)}
        </p>

        {summary.days.length > 1 && summary.total > 0 && (
          <ol aria-label="Time per Day" className="time-plot relative mt-4 flex items-end">
            {summary.days.map((time, index) => {
              const date = addDays(range.from, index);
              return (
                <li
                  key={date}
                  className="relative flex min-w-0 flex-1 flex-col items-center gap-2"
                  title={`${shortDate(date, today)}: ${spentLabel(time)}`}
                >
                  <span className="flex h-24 w-full items-end justify-center">
                    <span
                      className="time-bar"
                      style={{ height: `${Math.max(time > 0 ? 4 : 0, (time / max) * 100)}%` }}
                    />
                  </span>
                  <span className="sr-only">
                    {shortDate(date, today)}: {spentLabel(time)}
                  </span>
                  {summary.days.length <= 7 && (
                    <span aria-hidden className="text-xs text-muted">
                      {weekday.format(new Date(`${date}T12:00:00Z`))}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {summary.rows.length === 0 ? (
        <EmptyState title="No time logged">
          Start a timer on a task, or add time by hand in its details.
        </EmptyState>
      ) : (
        <table className="w-full text-sm max-md:text-base">
          <caption className="sr-only">Time by {groupLabel.toLowerCase()}</caption>
          <thead>
            <tr className="border-b border-line text-left text-xs text-muted">
              <th scope="col" className="py-2 font-semibold">
                {groupLabel}
              </th>
              <th scope="col" className="w-px py-2 pl-3 text-right font-semibold whitespace-nowrap">
                Time
              </th>
              <th scope="col" className="w-px py-2 pl-3 text-right font-semibold whitespace-nowrap">
                Hours
              </th>
            </tr>
          </thead>
          <tbody>
            {summary.rows.map((row) => (
              <tr key={row.key} className="border-b border-line">
                <th
                  scope="row"
                  className="max-w-0 truncate py-2 text-left font-normal text-fg max-md:py-3.5"
                >
                  {name(row.key)}
                </th>
                <td className="py-2 pl-3 text-right whitespace-nowrap tabular-nums">
                  {spentLabel(row.total)}
                </td>
                <td className="py-2 pl-3 text-right text-muted tabular-nums">
                  {hoursLabel(row.total)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {by === "label" && summary.rows.length > 0 && (
        <p className="mt-2 text-xs text-faint">
          A task with several labels counts under each of them.
        </p>
      )}
    </div>
  );
}

/** Every running timer, with pause or resume and stop (more than one with parallel timers). */
function Running({ now }: { now: number }) {
  const workspace = useWorkspace();
  const { tasks, timeEntries } = useWorkspaceState();
  const { run, openTask } = useUi();
  const timers = timeEntries.filter((entry) => entry.endedAt === null);
  return (
    <section aria-labelledby="running-timers" className="mb-6">
      <h2 id="running-timers" className="section-heading">
        Running
      </h2>
      <ul>
        {timers.map((entry) => {
          const task = tasks.find((item) => item.id === entry.taskId);
          const paused = entry.pausedAt !== null;
          return (
            <li
              key={entry.id}
              className="flex items-center gap-2 border-b border-line py-2 text-sm max-md:min-h-14 max-md:text-base"
            >
              <button
                type="button"
                className="min-w-0 flex-1 truncate rounded-sm text-left"
                disabled={!task}
                onClick={() => task && openTask(task.id)}
              >
                {task?.title ?? "Deleted task"}
              </button>
              <span className="font-mono text-xs tabular-nums text-muted">
                {paused ? "Paused " : ""}
                {clockLabel(entryDuration(entry, now))}
              </span>
              <button
                type="button"
                className="icon-button size-7 pointer-coarse:size-11"
                aria-label={`${paused ? "Resume" : "Pause"} timer on ${task?.title ?? "deleted task"}`}
                onClick={() =>
                  run(() =>
                    paused ? workspace.resumeTimer(entry.id) : workspace.pauseTimer(entry.id)
                  )
                }
              >
                {paused ? <LuPlay aria-hidden size={14} /> : <LuPause aria-hidden size={14} />}
              </button>
              <button
                type="button"
                className="icon-button size-7 pointer-coarse:size-11"
                aria-label={`Stop timer on ${task?.title ?? "deleted task"}`}
                onClick={() => run(() => workspace.stopTimer(entry.id))}
              >
                <LuSquare aria-hidden size={13} />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
