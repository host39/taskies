import { calendarTitle, type Due, type Task } from "@taskies/wasm";
import { loadCaldav, readPriority, writePriority } from "@taskies/wasm/caldav";
import { isAndroid, isNative } from "@web/native";
import {
  type Adapter,
  type Outgoing,
  type RunInput,
  type RunOutput,
  SyncError,
} from "@web/sync/types";
import { localDate, localTime } from "@web/views/dates";
import { z } from "zod";

const providerSchema = z.enum(["opentasks", "jtx"]);
type ProviderId = z.infer<typeof providerSchema>;
type Provider = { id: ProviderId; name: string; granted: boolean };
export type ProviderList = { id: string; account: string; name: string; writable: boolean };
type TaskFields = {
  title: string;
  notes: string | null;
  priority: number;
  start: number | null;
  due: number | null;
  allDay: boolean;
  timezone: string | null;
  completed: number | null;
  recurrence: string | null;
  startAllDay?: boolean;
  dueAllDay?: boolean;
  startTimezone?: string | null;
  dueTimezone?: string | null;
};
export type ProviderTask = {
  id: string;
  uid?: string;
  revision: string;
  startAllDay?: boolean;
  dueAllDay?: boolean;
  startTimezone?: string | null;
  dueTimezone?: string | null;
} & Pick<TaskFields, "title" | "priority" | "allDay"> &
  Partial<TaskFields>;
type Scope = { provider: ProviderId; account: string; list: string };
type Write = Scope & {
  id?: string;
  revision?: string;
  task?: Partial<TaskFields>;
  token?: string;
};
type Call = <Result>(command: string, args?: Record<string, unknown>) => Promise<Result>;

async function invoke<Result>(command: string, args?: Record<string, unknown>): Promise<Result> {
  const tauri = await import("@tauri-apps/api/core");
  return tauri.invoke(`plugin:davx|${command}`, args);
}

export function hasDavx(): boolean {
  return isNative() && isAndroid();
}

export async function davxProviders(): Promise<Provider[]> {
  return (await invoke<{ providers: Provider[] }>("providers")).providers;
}

export async function davxLists(provider: ProviderId): Promise<ProviderList[]> {
  const { granted } = await invoke<{ granted: boolean }>("permission", { provider });
  if (!granted) throw new Error("Allow task access in Android to connect DAVx⁵.");
  const account =
    provider === "jtx" ? (await invoke<{ account?: string }>("choose_account")).account : undefined;
  if (provider === "jtx" && !account) return [];
  return (await invoke<{ lists: ProviderList[] }>("lists", { provider, account })).lists;
}

const settings = z.object({
  provider: providerSchema,
  account: z.string().min(1),
  list: z.string().min(1),
  project: z.string().min(1),
  records: z.array(
    z.object({
      remote: z.string(),
      local: z.string(),
      revision: z.string(),
      uid: z.string().optional(),
      baseline: z.object({
        title: z.string(),
        notes: z.string(),
        priority: z.number(),
        completed: z.number().nullable(),
        recurrence: z.string().nullable(),
        start: z.object({ date: z.string(), time: z.string().nullable() }).nullable(),
        due: z.object({ date: z.string(), time: z.string().nullable() }).nullable(),
      }),
    })
  ),
});

type Settings = z.infer<typeof settings>;
type Mapping = Settings["records"][number];
type Fields = Mapping["baseline"];

export function davxState(provider: ProviderId, list: ProviderList, project: string): Settings {
  return { provider, list: list.id, account: list.account, project, records: [] };
}

export function davxConnected(state: unknown, provider: ProviderId, list: ProviderList): boolean {
  const parsed = settings.safeParse(state);
  return (
    parsed.success &&
    parsed.data.provider === provider &&
    parsed.data.account === list.account &&
    parsed.data.list === list.id
  );
}

function date(
  value: number | null | undefined,
  allDay: boolean,
  timezone?: string | null
): Due | null {
  if (value == null) return null;
  const instant = new Date(value);
  if (allDay) return { date: instant.toISOString().slice(0, 10), time: null };
  if (!timezone) return { date: localDate(instant), time: localTime(instant) };
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const part = (kind: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === kind)?.value;
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    time: `${part("hour")}:${part("minute")}:${part("second")}`,
  };
}

function fields(row: ProviderTask): Fields {
  return {
    title: calendarTitle(row.title),
    notes: row.notes ?? "",
    priority: readPriority(row.priority),
    start: date(
      row.start,
      row.startAllDay ?? row.allDay,
      typeof row.startAllDay === "boolean" ? row.startTimezone : row.timezone
    ),
    due: date(
      row.due,
      row.dueAllDay ?? row.allDay,
      typeof row.dueAllDay === "boolean" ? row.dueTimezone : row.timezone
    ),
    completed: row.completed ?? null,
    recurrence: row.recurrence ?? null,
  };
}

function localFields(task: Task): Fields {
  return {
    title: task.title,
    notes: task.notes,
    priority: task.priority,
    completed: task.completedAt,
    recurrence: task.recurrence?.rule ?? null,
    start: task.start ?? null,
    due: task.due,
  };
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function epoch(value: Due | null, timezone?: string | null): number | null {
  if (!value) return null;
  if (!value.time) return Date.parse(value.date);
  if (!timezone) return Date.parse(`${value.date}T${value.time}`);
  const wall = Date.parse(`${value.date}T${value.time}Z`);
  let instant = wall;
  for (let attempt = 0; attempt < 4; attempt++) {
    const converted = date(instant, false, timezone);
    const difference = wall - Date.parse(`${converted?.date}T${converted?.time}Z`);
    if (difference === 0) return instant;
    instant += difference;
  }
  throw new TaskDateRefusal("This time does not exist in the DAVx⁵ task’s time zone.");
}

class TaskDateRefusal extends Error {}

function dateFields(
  value: Fields,
  provider: ProviderId,
  before?: Fields,
  remote?: ProviderTask
): Partial<TaskFields> {
  const startChanged = !before || !same(before.start, value.start);
  const dueChanged = !before || !same(before.due, value.due);
  if (!startChanged && !dueChanged) return {};
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (provider === "jtx") {
    const startZone = value.start?.time
      ? remote?.startAllDay === false
        ? (remote.startTimezone ?? null)
        : zone
      : "UTC";
    const dueZone = value.due?.time
      ? remote?.dueAllDay === false
        ? (remote.dueTimezone ?? null)
        : zone
      : "UTC";
    return {
      ...(startChanged
        ? {
            start: epoch(value.start, startZone),
            startTimezone: startZone,
            startAllDay: !value.start?.time,
          }
        : {}),
      ...(dueChanged
        ? {
            due: epoch(value.due, dueZone),
            dueTimezone: dueZone,
            dueAllDay: !value.due?.time,
          }
        : {}),
    };
  }
  if (value.start && value.due && Boolean(value.start.time) !== Boolean(value.due.time)) {
    throw new TaskDateRefusal(
      "OpenTasks requires both task dates to be all-day or both to have a time."
    );
  }
  const allDay = !(value.start?.time || value.due?.time);
  const timezone = allDay ? "UTC" : (remote?.timezone ?? zone);
  return {
    allDay,
    timezone,
    ...(startChanged ? { start: epoch(value.start, timezone) } : {}),
    ...(dueChanged ? { due: epoch(value.due, timezone) } : {}),
  };
}

function patch(
  value: Fields,
  provider: ProviderId,
  before?: Fields,
  remote?: ProviderTask
): Partial<TaskFields> {
  const result = dateFields(value, provider, before, remote);
  if (!before || calendarTitle(before.title) !== value.title) result.title = value.title;
  if (!before || before.notes !== value.notes) result.notes = value.notes;
  if (!before || before.priority !== value.priority)
    result.priority = writePriority(value.priority) ?? 0;
  if (!before || before.completed !== value.completed) result.completed = value.completed;
  // A start-only rule has no local recurrence field. Other edits must keep it at the provider.
  const previousRecurrence = before?.due ? before.recurrence : null;
  if (!before || (value.due && previousRecurrence !== value.recurrence)) {
    result.recurrence = value.recurrence;
  }
  return result;
}

function imported(
  row: ProviderTask,
  id: string,
  projectId: string,
  now: number,
  previous?: Task
): Task {
  const value = fields(row);
  return {
    id,
    projectId,
    sectionId: null,
    parentId: null,
    order: now,
    labels: [],
    createdAt: now,
    ...previous,
    updatedAt: now,
    title: value.title,
    notes: value.notes,
    priority: value.priority,
    due: value.due,
    start: value.start,
    completedAt: value.completed,
    recurrence:
      value.due && value.recurrence
        ? {
            rule: value.recurrence,
            fromCompletion:
              previous?.recurrence?.rule === value.recurrence && previous.recurrence.fromCompletion,
          }
        : null,
  };
}

function error(message: string): SyncError {
  return new SyncError(message, "error");
}

type QueuedWrite = { id: string; change: Write; value?: Fields };
type Decision = QueuedWrite | "done" | "conflict";

function prepareWrite(
  { entry, data }: Outgoing,
  state: Settings,
  scope: Scope,
  known: Mapping | undefined,
  remote: ProviderTask | undefined
): Decision {
  const task = data as unknown as Task | null;
  if (!task && !remote) return "done";
  if (task && task.projectId !== state.project) {
    throw error("Sync tasks only inside the connected DAVx⁵ list.");
  }
  const value = task ? localFields(task) : undefined;
  const actual = remote ? fields(remote) : undefined;
  if (value && actual && same(value, actual)) return "done";
  const changes = value
    ? patch(value, state.provider, known?.baseline ?? actual, remote)
    : undefined;
  if (changes && !Object.keys(changes).length) return "done";
  if (!known && remote && task) {
    throw error(
      "A previously submitted DAVx⁵ task has different contents. Both versions were kept."
    );
  }
  if (known && (!remote || remote.uid !== known.uid || remote.revision !== known.revision)) {
    return "conflict";
  }
  return {
    id: entry.id,
    value,
    change: {
      ...scope,
      id: remote?.id,
      revision: remote?.revision,
      task: changes,
      token: remote ? undefined : `taskies-${entry.record}`,
    },
  };
}

function mapping(row: ProviderTask, local: string): Mapping {
  return { local, remote: row.id, revision: row.revision, uid: row.uid, baseline: fields(row) };
}

type PushResult = {
  byRemote: Map<string, Mapping>;
  conflicts: Set<string>;
  refusedDates: Map<string, string>;
  done: string[];
  wrote: boolean;
};

function pull(
  input: RunInput,
  state: Settings,
  rows: ProviderTask[],
  { byRemote, conflicts, refusedDates, done }: PushResult
): RunOutput {
  const local = new Map(input.snapshot.tasks.map((task) => [task.id, task]));
  const seen = new Set<string>();
  const records: Mapping[] = [];
  const put: Task[] = [];
  for (const row of rows) {
    const known = byRemote.get(row.id);
    if (known && conflicts.has(known.local)) {
      records.push(known);
      seen.add(known.local);
      continue;
    }
    if (known?.revision && known.uid && known.uid !== row.uid) {
      throw error("Android replaced a DAVx⁵ task identifier. The local task was kept.");
    }
    const id = known?.local ?? `davx-${input.account.id}-${row.id}`;
    seen.add(id);
    records.push(mapping(row, id));
    if (!known || known.revision !== row.revision || !local.has(id)) {
      put.push(imported(row, id, state.project, input.now, local.get(id)));
    }
  }
  const deletes: string[] = [];
  const dependents = new Set([
    ...input.snapshot.tasks.flatMap((task) => (task.parentId ? [task.parentId] : [])),
    ...input.snapshot.attachments.map((item) => item.taskId),
    ...input.snapshot.timeEntries.map((item) => item.taskId),
  ]);
  for (const item of state.records) {
    if (seen.has(item.local)) continue;
    if (conflicts.has(item.local) || (local.has(item.local) && dependents.has(item.local))) {
      // A provider deletion cannot silently strand data that lives only in Taskies.
      records.push(item);
      conflicts.add(item.local);
    } else {
      deletes.push(item.local);
    }
  }
  const warnings = [...new Set(refusedDates.values())].map(
    (message) => `${message} The change stays queued.`
  );
  const remaining = conflicts.size - refusedDates.size;
  if (remaining > 0) {
    warnings.push(
      `${remaining} DAVx⁵ changes need attention. The local versions are still on this device.`
    );
  }
  return {
    state: { ...state, records },
    meta: [],
    done,
    remote: put.length || deletes.length ? { tasks: { put, delete: deletes } } : {},
    warnings,
  };
}

export class DavxAdapter implements Adapter {
  constructor(private readonly call: Call = invoke) {}

  async run(input: RunInput): Promise<RunOutput> {
    const parsed = settings.safeParse(input.account.state);
    if (!parsed.success) throw error("Reconnect the DAVx⁵ task list before syncing.");
    const state = parsed.data;
    const project = input.snapshot.projects.find((row) => row.id === state.project);
    if (project?.account !== input.account.id || project.parentId) {
      throw error(
        "The DAVx⁵ project was moved or removed. Restore it or disconnect the account in Settings."
      );
    }
    await loadCaldav();
    const scope = { provider: state.provider, account: state.account, list: state.list };
    const { lists } = await this.call<{ lists: ProviderList[] }>("lists", {
      provider: state.provider,
      account: state.account,
    });
    const list = lists.find((item) => item.account === state.account && item.id === state.list);
    if (!list)
      throw error("The DAVx⁵ task list is unavailable. Check Android permissions and DAVx⁵.");
    const getTasks = async () => {
      const { tasks } = await this.call<{ tasks: ProviderTask[] }>("tasks", scope);
      return tasks.map((row) => ({ ...row, uid: row.uid ?? undefined }));
    };
    const rows = await getTasks();
    const result = await this.push(input, state, scope, list, rows);
    return pull(input, state, result.wrote ? await getTasks() : rows, result);
  }

  private async push(
    input: RunInput,
    state: Settings,
    scope: Scope,
    list: ProviderList,
    rows: ProviderTask[]
  ): Promise<PushResult> {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byUid = new Map(rows.map((row) => [row.uid, row]));
    const byLocal = new Map(state.records.map((item) => [item.local, item]));
    const byRemote = new Map(state.records.map((item) => [item.remote, item]));
    const conflicts = new Set<string>();
    const refusedDates = new Map<string, string>();
    const done: string[] = [];
    let wrote = false;
    for (const outgoing of input.changes) {
      const { entry } = outgoing;
      if (entry.kind !== "tasks") {
        done.push(entry.id); // Unsupported records stay on this device.
        continue;
      }
      const id = entry.record;
      const known = byLocal.get(id);
      const remote = known ? byId.get(known.remote) : byUid.get(`taskies-${id}`);
      let decision: Decision;
      try {
        decision = prepareWrite(outgoing, state, scope, known, remote);
      } catch (reason) {
        if (!(reason instanceof TaskDateRefusal)) throw reason;
        conflicts.add(id);
        refusedDates.set(id, reason.message);
        continue;
      }
      if (decision === "done") {
        if (!known && remote) byRemote.set(remote.id, mapping(remote, id));
        done.push(entry.id);
        continue;
      }
      if (decision === "conflict") {
        conflicts.add(id);
        continue;
      }
      if (!list.writable)
        throw error("The DAVx⁵ list is read-only. Pending edits remain on this device.");
      const result = await this.call<{ id?: string; conflict: boolean }>("write", decision.change);
      if (result.conflict) {
        conflicts.add(id);
        continue;
      }
      if (decision.value) {
        if (!result.id) throw error("Android did not confirm the DAVx⁵ task write.");
        byRemote.set(result.id, {
          local: id,
          remote: result.id,
          revision: "",
          baseline: decision.value,
        });
      }
      wrote = true;
      done.push(entry.id);
    }
    return { byRemote, conflicts, refusedDates, done, wrote };
  }
}
