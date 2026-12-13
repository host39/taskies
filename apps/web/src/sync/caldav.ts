// The CalDAV adapter (`docs/sync.md`, "Adapter API"). Every protocol decision (bodies, parsing,
// sync plans, conflict rules, the VTODO mapping) is in `@taskies/wasm/caldav`; this module does
// the HTTP with `fetch` and Basic auth, and keeps one `SyncState` per calendar in the account.
// A project that joins the account without a calendar (new, or moved in) gets one made with
// MKCALENDAR in the next run, which then pushes its tasks. Renaming or recolouring a project
// changes its calendar with PROPPATCH.

import { createProject, type Label, type Project, type Task } from "@taskies/wasm";
import {
  type Collection,
  calendarHref,
  calendarsBody,
  canonicalHref,
  confirmPush,
  type Outgoing as DavOutgoing,
  type DavRequest,
  type DavResponse,
  errorCondition,
  etagsBody,
  homeBody,
  homeHref,
  isStale,
  isTokenInvalid,
  joinHref,
  loadCaldav,
  type Mapping,
  type Multistatus,
  mergePull,
  mkcalendarBody,
  multigetBody,
  newSyncState,
  type Pull,
  parseMultistatus,
  planListing,
  planPush,
  planSync,
  principalBody,
  principalHref,
  proppatchBody,
  refusedProperties,
  resolveConflict,
  type SyncState,
  syncBody,
  taskCalendars,
} from "@taskies/wasm/caldav";
import { log } from "@web/logging";
import { type Change, syncKey } from "@web/store/types";
import {
  type Adapter,
  chunks,
  type Fetch,
  type Outgoing,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";
import { colorHex } from "@web/views/colors";

/** Where the settings page sends users whose CalDAV server does not allow this site. */
export const CORS_HELP = "https://github.com/host39/taskies/blob/main/docs/sync.md#caldav";

/**
 * One synced task calendar and the project it maps to. `name` and `color` are the project's
 * name and colour last written to the calendar (or read from it); a project that differs gets a
 * PROPPATCH. Without `color` (a calendar picked from the server), the project's colour is taken
 * as the start, so picking a calendar never recolours it.
 */
export type Calendar = { projectId: string; name: string; color?: string; state: SyncState };

/**
 * What a CalDAV account keeps in `state`: the synced calendars and the calendar home set (a
 * canonical href), where new calendars are made. Accounts added before `home` was kept find it
 * again when they first need it.
 */
export type CaldavState = { home?: string; calendars: Calendar[] };

/** What discovery finds: the calendar home set and its task calendars. */
export type Discovery = { home: string; calendars: Collection[] };

/** A calendar picked to sync and the new project it maps to. */
export type Picked = { calendar: Collection; project: Project };

/** Multiget batch size (`docs/sync.md`). */
const BATCH = 100;

export function readState(state: unknown): CaldavState {
  const read = state as Partial<CaldavState> | null;
  const calendars = Array.isArray(read?.calendars) ? read.calendars : [];
  return typeof read?.home === "string" ? { home: read.home, calendars } : { calendars };
}

/** The calendars of picked task lists, to add to an account's state. */
export function startCalendars(picked: { calendar: Collection; projectId: string }[]): Calendar[] {
  return picked.map(({ calendar, projectId }) => ({
    projectId,
    name: calendar.name,
    state: newSyncState(canonicalHref(calendar.href)),
  }));
}

/** The starting state for the calendars picked when the account is added. */
export function startState(
  picked: { calendar: Collection; projectId: string }[],
  home?: string
): CaldavState {
  const calendars = startCalendars(picked);
  return home ? { home, calendars } : { calendars };
}

/** A new top-level project for each picked calendar, after the existing projects. */
export function calendarProjects(
  calendars: Collection[],
  projects: Project[],
  now: number,
  id: () => string
): Picked[] {
  let order = projects.reduce((max, project) => Math.max(max, project.order + 1), 0);
  return calendars.map((calendar) => ({
    calendar,
    project: createProject({ name: calendar.name, order: order++ }, id(), now),
  }));
}

/** The task calendars of an account that it does not sync yet. */
export function unsynced(found: Collection[], state: unknown): Collection[] {
  const synced = new Set(readState(state).calendars.map((calendar) => calendar.state.href));
  return found.filter((calendar) => !synced.has(canonicalHref(calendar.href)));
}

function basic(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

function zone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

type Options = { depth?: 0 | 1; body?: string; type?: string; headers?: Record<string, string> };

/** HTTP for one account: Basic auth, URLs resolved against the account URL. */
class Client {
  constructor(
    private readonly fetcher: Fetch,
    private readonly url: string,
    private readonly auth: string
  ) {}

  async send(method: string, href: string, options: Options = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: this.auth, ...options.headers };
    if (options.depth !== undefined) headers.depth = String(options.depth);
    if (options.body !== undefined) {
      headers["content-type"] = options.type ?? "application/xml; charset=utf-8";
    }
    let response: Response;
    try {
      response = await this.fetcher(joinHref(this.url, href), {
        method,
        headers,
        body: options.body,
      });
    } catch {
      throw new SyncError(
        "The CalDAV server cannot be reached from this browser. It may be offline, or it does not allow this site (CORS).",
        typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "error",
        undefined,
        CORS_HELP
      );
    }
    if (response.status === 401) {
      throw new SyncError("The server refused the user name or app password.", "signedOut");
    }
    return response;
  }

  /** A request that must answer `207 Multi-Status`. */
  async multistatus(method: string, href: string, options: Options): Promise<Multistatus> {
    const response = await this.send(method, href, options);
    const text = await response.text();
    if (response.status !== 207) {
      throw new SyncError(`The CalDAV server answered ${response.status} to ${method}.`, "error");
    }
    try {
      return parseMultistatus(text);
    } catch (error) {
      throw new SyncError(`The CalDAV server sent an unreadable answer: ${error}`, "error");
    }
  }
}

/**
 * The calendar home set of the account URL (a canonical href): the URL may be a principal, a
 * home set, or a server root that names the principal.
 */
async function findHome(client: Client, url: string): Promise<string> {
  const start = await client.multistatus("PROPFIND", url, { depth: 0, body: principalBody() });
  const principal = principalHref(start);
  let home = homeHref(start);
  if (principal && !home) {
    home = homeHref(
      await client.multistatus("PROPFIND", principal, { depth: 0, body: homeBody() })
    );
  }
  return canonicalHref(home ?? url);
}

/**
 * Finds the user's task calendars from a URL: the principal, its calendar home set, and the
 * collections there that hold `VTODO`s.
 */
export async function discover(
  url: string,
  username: string,
  password: string,
  fetcher: Fetch = (input, init) => fetch(input, init)
): Promise<Discovery> {
  await loadCaldav();
  const client = new Client(fetcher, url, basic(username, password));
  const home = await findHome(client, url);
  const listing = await client.multistatus("PROPFIND", home, {
    depth: 1,
    body: calendarsBody(),
  });
  const calendars = taskCalendars(listing).map((calendar) => ({
    ...calendar,
    href: canonicalHref(calendar.href),
  }));
  return { home, calendars };
}

function resource(href: string, response: Response, data: string): DavResponse {
  return {
    href,
    etag: response.headers.get("etag") ?? undefined,
    data,
    collection: false,
    calendar: false,
    components: [],
    readOnly: false,
  };
}

/**
 * The uploads for one calendar: tasks of its project (`projectId`, `null` when the project
 * left the account), and deletions of tasks it holds that were deleted or moved elsewhere.
 */
function uploads(
  pending: Outgoing[],
  state: SyncState,
  projectId: string | null
): { entry: Outgoing["entry"]; change: DavOutgoing }[] {
  const known = new Set(Object.values(state.items).map((item) => item.taskId));
  return pending.flatMap(({ entry, data }) => {
    const task = data as Task | null;
    if (task && projectId !== null && task.projectId === projectId) {
      return [{ entry, change: { taskId: entry.record, task } }];
    }
    // Deleted, or moved out of the calendar.
    return known.has(entry.record) ? [{ entry, change: { taskId: entry.record } }] : [];
  });
}

/** A task change of a project whose calendar could not be made: it waits for the next run. */
function held(kind: string, data: unknown, waiting: Set<string>): boolean {
  const project = (data as Task | null)?.projectId;
  return kind === "tasks" && project !== undefined && waiting.has(project);
}

type PushContext = {
  mapping: () => Mapping;
  remote: Change;
  labels: Label[];
  tasks: Task[];
  done: (taskId: string) => void;
  warnings: string[];
};

export class CaldavAdapter implements Adapter {
  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {}

  async run({ account, secret, changes, snapshot, now }: RunInput): Promise<RunOutput> {
    if (!secret) throw new SyncError("Enter the app password to sync.", "signedOut");
    await loadCaldav();
    const client = new Client(this.fetcher, account.url, basic(account.username, secret));
    const remote: Change = {};
    const done = new Set<string>();
    const warnings: string[] = [];
    const labels = [...snapshot.labels];
    const pending = changes.filter(({ entry }) => entry.kind === "tasks");
    const pendingIds = pending.map(({ entry }) => entry.record);
    const calendars: Calendar[] = [];
    const uploading = new Set<string>();
    const start = readState(account.state);
    const { home, created, waiting } = await this.prepare(
      client,
      account,
      start,
      snapshot,
      warnings
    );

    for (const mapped of [...start.calendars, ...created]) {
      const project = snapshot.projects.find((row) => row.id === mapped.projectId);
      const member = project?.account === account.id;
      const calendar = member ? await this.patch(client, mapped, project, warnings) : mapped;
      const mapping = (): Mapping => ({
        projectId: calendar.projectId,
        zone: zone(),
        labels,
        now,
      });
      let state = calendar.state;
      if (member) {
        state = await this.pull(client, state, {
          mapping,
          local: snapshot.tasks.filter((task) => task.projectId === calendar.projectId),
          pending: pendingIds,
          remote,
          labels,
          done: (id) => done.add(syncKey(account.id, "tasks", id)),
          warnings,
        });
      }
      // A change the pull settled (the server copy was newer) is done: it is not uploaded.
      const outgoing = uploads(
        pending.filter(({ entry }) => !done.has(entry.id)),
        state,
        member ? calendar.projectId : null
      );
      for (const { entry } of outgoing) uploading.add(entry.id);
      state = await this.push(
        client,
        state,
        outgoing.map(({ change }) => change),
        {
          mapping,
          remote,
          labels,
          tasks: snapshot.tasks,
          done: (id) => done.add(syncKey(account.id, "tasks", id)),
          warnings,
        }
      );
      // A project moved out of the account takes its calendar mapping with it.
      if (member) calendars.push({ ...calendar, state });
    }
    // Sections, time entries, project fields other than the name and colour (sent with
    // PROPPATCH above) and records of other kinds have no CalDAV form: they stay on the device.
    // Tasks outside any synced calendar have nothing to upload. A failed upload keeps its entry
    // for the next run, and so do the tasks of a project whose calendar could not be made.
    for (const { entry, data } of changes) {
      if (!uploading.has(entry.id) && !held(entry.kind, data, waiting)) done.add(entry.id);
    }
    const state: CaldavState = home ? { home, calendars } : { calendars };
    return {
      state,
      remote,
      meta: [],
      done: [...done],
      warnings,
    };
  }

  /**
   * Makes a calendar for each project that joined the account without one (made in it, or
   * moved in), finding the home set first when the account has none stored. `waiting` holds
   * the projects whose calendar could not be made.
   */
  private async prepare(
    client: Client,
    account: RunInput["account"],
    start: CaldavState,
    snapshot: RunInput["snapshot"],
    warnings: string[]
  ): Promise<{ home?: string; created: Calendar[]; waiting: Set<string> }> {
    let home = start.home;
    const mapped = new Set(start.calendars.map((calendar) => calendar.projectId));
    const created: Calendar[] = [];
    const waiting = new Set<string>();
    for (const project of snapshot.projects) {
      if (project.account !== account.id || project.inbox || mapped.has(project.id)) continue;
      home ??= await findHome(client, account.url);
      const made = await this.create(client, home, project);
      if (typeof made === "string") {
        warnings.push(made);
        waiting.add(project.id);
      } else {
        created.push(made);
      }
    }
    return { home, created, waiting };
  }

  /**
   * Makes the calendar of a project (MKCALENDAR) in the home set. When one already exists at
   * that href (a project that left the account and came back), it is used if it holds tasks.
   * Returns a warning when there is no calendar to sync.
   */
  private async create(client: Client, home: string, project: Project): Promise<Calendar | string> {
    const href = calendarHref(home, project.id);
    const response = await client.send("MKCALENDAR", href, {
      body: mkcalendarBody(project.name, project.color ? colorHex(project.color) : null),
    });
    const text = await response.text();
    const calendar = (): Calendar => ({
      projectId: project.id,
      name: project.name,
      color: project.color,
      state: newSyncState(href),
    });
    if (response.ok) return calendar();
    if (response.status === 405) {
      const existing = await client.multistatus("PROPFIND", href, {
        depth: 0,
        body: calendarsBody(),
      });
      if (taskCalendars(existing).length) return calendar();
    }
    const condition = errorCondition(text);
    log("warn", "web.sync.caldav.mkcalendar.failed", { status: response.status, condition });
    return `The task list for ${project.name} could not be made on the server (${response.status}${condition ? `, ${condition}` : ""}). Its tasks stay on this device until it can.`;
  }

  /**
   * Renames or recolours the calendar of a project (PROPPATCH) when the project's name or
   * colour changed since they were last written. A property the server refuses (a read-only or
   * protected calendar) stays changed on this device only, with a warning; a server error keeps
   * the change for the next run.
   */
  private async patch(
    client: Client,
    calendar: Calendar,
    project: Project,
    warnings: string[]
  ): Promise<Calendar> {
    const synced: Calendar = { ...calendar, name: project.name, color: project.color };
    const rename = project.name !== calendar.name;
    const recolor = calendar.color !== undefined && project.color !== calendar.color;
    if (!rename && !recolor) return synced;
    const response = await client.send("PROPPATCH", calendar.state.href, {
      body: proppatchBody(rename ? project.name : null, recolor ? colorHex(project.color) : null),
    });
    const text = await response.text();
    const refused = response.status === 207 ? refusedProperties(text) : [];
    if (response.ok && !refused.length) return synced;
    log("warn", "web.sync.caldav.proppatch.failed", { status: response.status, refused });
    if (response.status >= 500) {
      warnings.push(
        `The task list for ${project.name} could not be renamed or recoloured on the server (${response.status}). It is tried again at the next sync.`
      );
      return calendar;
    }
    warnings.push(
      `The server kept the old name or colour of the task list for ${project.name} (${refused.length ? refused.join(", ") : response.status}). The change stays on this device.`
    );
    return synced;
  }

  private async pull(
    client: Client,
    start: SyncState,
    context: {
      mapping: () => Mapping;
      local: Task[];
      pending: string[];
      remote: Change;
      labels: Label[];
      done: (taskId: string) => void;
      warnings: string[];
    }
  ): Promise<SyncState> {
    let state = start;
    const check = await client.multistatus("PROPFIND", state.href, {
      depth: 0,
      body: calendarsBody(),
    });
    const info = check.responses[0];
    if (!isStale(state, info?.ctag, info?.syncToken)) return state;
    const report = info?.syncToken !== undefined || state.syncToken !== undefined;
    let pull: Pull;
    do {
      if (report) {
        const answer = await this.report(client, state);
        state = answer.state;
        pull = planSync(state, answer.multistatus);
      } else {
        const listing = await client.multistatus("PROPFIND", state.href, {
          depth: 1,
          body: etagsBody(),
        });
        pull = planListing(state, listing, info?.ctag);
      }
      const fetched: DavResponse[] = [];
      for (const batch of chunks(pull.fetch, BATCH)) {
        const answer = await client.multistatus("REPORT", state.href, {
          depth: 1,
          body: multigetBody(batch),
        });
        fetched.push(...answer.responses);
      }
      const pulled = mergePull(
        state,
        pull,
        fetched,
        context.local,
        context.pending,
        context.mapping()
      );
      for (const task of pulled.tasks) remoteRow(context.remote, "tasks", task.id, task);
      for (const id of pulled.deleted) remoteRow(context.remote, "tasks", id, null);
      for (const label of pulled.labels) {
        remoteRow(context.remote, "labels", label.id, label);
        context.labels.push(label);
      }
      for (const id of pulled.dropped) context.done(id);
      for (const error of pulled.errors) {
        log("warn", "web.sync.caldav.item.unreadable", { href: error.href, error: error.message });
        context.warnings.push(`A calendar entry could not be read: ${error.message}.`);
      }
      state = pulled.state;
    } while (report && pull.more);
    return state;
  }

  /** A `sync-collection` report; an expired token is dropped and the report sent again. */
  private async report(
    client: Client,
    state: SyncState
  ): Promise<{ state: SyncState; multistatus: Multistatus }> {
    const response = await client.send("REPORT", state.href, {
      depth: 0,
      body: syncBody(state.syncToken),
    });
    const text = await response.text();
    if ((response.status === 403 || response.status === 409) && isTokenInvalid(text)) {
      const fresh = { ...state, syncToken: undefined };
      const multistatus = await client.multistatus("REPORT", state.href, {
        depth: 0,
        body: syncBody(null),
      });
      return { state: fresh, multistatus };
    }
    if (response.status !== 207) {
      throw new SyncError(`The CalDAV server answered ${response.status} to REPORT.`, "error");
    }
    return { state, multistatus: parseMultistatus(text) };
  }

  private async push(
    client: Client,
    start: SyncState,
    outgoing: DavOutgoing[],
    context: PushContext
  ): Promise<SyncState> {
    let state = start;
    if (!outgoing.length) return state;
    const plan = planPush(state, outgoing, context.mapping());
    for (const id of plan.unchanged) context.done(id);
    for (const request of plan.requests) {
      const response = await this.upload(client, request);
      if (response.ok || (request.method === "DELETE" && response.status === 404)) {
        state = confirmPush(state, request, response.headers.get("etag"));
        context.done(request.taskId);
      } else if (response.status === 412 || (response.status === 404 && request.ifMatch)) {
        state = await this.conflict(client, state, request, context);
      } else {
        context.warnings.push(`A task could not be uploaded (${response.status}).`);
      }
    }
    return state;
  }

  /** The server copy changed since the last sync: fetch it and let the later change win. */
  private async conflict(
    client: Client,
    start: SyncState,
    request: DavRequest,
    context: PushContext
  ): Promise<SyncState> {
    const current = await client.send("GET", request.href);
    const body = current.ok ? resource(request.href, current, await current.text()) : null;
    const local = context.tasks.find((task) => task.id === request.taskId) ?? null;
    const resolved = resolveConflict(
      start,
      request,
      body,
      request.method === "DELETE" ? null : local,
      context.mapping()
    );
    let state = resolved.state;
    if (resolved.retry) {
      const again = await this.upload(client, resolved.retry);
      if (!again.ok) {
        context.warnings.push(`A task could not be uploaded (${again.status}).`);
        return state;
      }
      state = confirmPush(state, resolved.retry, again.headers.get("etag"));
    } else {
      if (resolved.task) remoteRow(context.remote, "tasks", resolved.task.id, resolved.task);
      for (const label of resolved.labels) {
        remoteRow(context.remote, "labels", label.id, label);
        context.labels.push(label);
      }
    }
    context.done(request.taskId);
    return state;
  }

  private upload(client: Client, request: DavRequest): Promise<Response> {
    const headers: Record<string, string> = {};
    if (request.ifMatch) headers["if-match"] = request.ifMatch;
    if (request.ifNoneMatch) headers["if-none-match"] = "*";
    return client.send(request.method, request.href, {
      body: request.body,
      type: "text/calendar; charset=utf-8",
      headers,
    });
  }
}
