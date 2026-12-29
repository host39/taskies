import { planDailySummary, type ReminderOptions, type Task } from "@taskies/wasm";
import { log } from "@web/logging";
import { isQuiet, quietEnd, reminderOptions, summaryTime } from "@web/reminders/options";
import { DAILY_SUMMARY, type Store } from "@web/store/types";
import { addDays, localDate } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

export const SUMMARY_TITLE = "Daily Summary";
export const DEFAULT_SUMMARY_TIME = "09:00:00";

type SummaryDay = { day: string; localAt: string; body: string };

function line(label: string, ids: string[], tasks: Map<string, Task>): string {
  const titles = ids.slice(0, 3).map((id) => {
    const title = tasks.get(id)?.title.replace(/\s+/g, " ").trim() ?? "";
    const letters = Array.from(title);
    return letters.length > 44 ? `${letters.slice(0, 43).join("")}…` : title;
  });
  const more = ids.length - titles.length;
  return `${label}: ${titles.join(", ")}${more ? ` and ${more} more` : ""}`;
}

function delivery(day: string, time: string, options: ReminderOptions): Date {
  const raw = Date.parse(`${day}T${time}`);
  return new Date(quietEnd(raw, options) ?? raw);
}

function summaryBody(tasks: Task[], day: string, time: string, options: ReminderOptions): string {
  const summary = planDailySummary(tasks, { time }, localDate(delivery(day, time, options)));
  if (!summary) return "";
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const lines = [];
  if (summary.today.length) lines.push(line("Today", summary.today, byId));
  if (summary.overdue.length) lines.push(line("Overdue", summary.overdue, byId));
  return lines.join("\n");
}

/** Android refreshes and reprojects these local days when its timer wakes. */
export function androidSummary(
  tasks: Task[],
  time: string | undefined,
  options: ReminderOptions,
  now: Date
): { time: string; days: SummaryDay[] } | undefined {
  if (!time) return undefined;
  const today = localDate(now);
  return {
    time,
    days: [-1, 0, 1].map((offset) => {
      const day = addDays(today, offset);
      return { day, localAt: `${day}T${time}`, body: summaryBody(tasks, day, time, options) };
    }),
  };
}

/** The most recent summary due today, including yesterday's overnight deferral. */
function dueDay(now: Date, time: string, options: ReminderOptions): string | undefined {
  const today = localDate(now);
  return [today, addDays(today, -1)].find((day) => {
    const at = delivery(day, time, options);
    return localDate(at) === today && at.getTime() <= now.getTime();
  });
}

type DailyNotifier = (body: string) => Promise<boolean>;

/** Browser and desktop delivery. The marker is device metadata, separate from workspace data. */
export class DailySummaries {
  private running = false;
  private delivered?: string;

  constructor(
    private readonly workspace: Pick<Workspace, "settings" | "getState">,
    private readonly store: Pick<Store, "loadDevice" | "write">,
    private readonly show: DailyNotifier,
    private readonly clock = Date.now
  ) {}

  start(): void {
    const tick = () => {
      this.check().catch((error: unknown) =>
        log("warn", "web.reminders.summary.failed", { error: String(error) })
      );
    };
    tick();
    setInterval(tick, 30_000);
  }

  async check(): Promise<void> {
    if (this.running || !this.due()) return;
    this.running = true;
    try {
      if (typeof navigator !== "undefined" && navigator.locks) {
        await navigator.locks.request("taskies:daily-summary", () => this.deliver());
      } else {
        await this.deliver();
      }
    } finally {
      this.running = false;
    }
  }

  private due() {
    const settings = this.workspace.settings();
    const time = summaryTime(settings);
    const now = new Date(this.clock());
    const options = reminderOptions(settings);
    if (!time || isQuiet(now.getTime(), options)) return;
    // Yesterday's slot can become today's summary when Quiet Hours span midnight.
    if (this.delivered && localDate(now) <= this.delivered) return;
    const day = dueDay(now, time, options);
    if (day) return { day, time, options };
  }

  private async deliver(): Promise<void> {
    const { meta } = await this.store.loadDevice();
    const known = meta.find((row) => row.id === DAILY_SUMMARY)?.summaryDay;
    if (known && (!this.delivered || known > this.delivered)) this.delivered = known;
    const due = this.due();
    if (!due) return;
    const { day, time, options } = due;
    const body = summaryBody(this.workspace.getState().tasks, day, time, options);
    if (!body || !(await this.show(body))) return;
    let summaryDay = localDate(new Date(this.clock()));
    if (summaryDay < day) summaryDay = day;
    this.delivered = summaryDay;
    await this.store.write({}, { meta: { put: [{ id: DAILY_SUMMARY, seq: 1, summaryDay }] } });
  }
}
