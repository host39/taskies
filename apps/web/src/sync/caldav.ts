// The CalDAV adapter (`docs/sync.md`, "Adapter API"). Every protocol decision (bodies, parsing,
// sync plans, conflict rules, the VTODO mapping) is in `@taskies/wasm/caldav`; this module does
// the HTTP with `fetch` and Basic auth, and keeps one `SyncState` per calendar in the account.

import type { Label, Task } from "@taskies/wasm";
import {
  type Collection,
  calendarsBody,
  canonicalHref,
  confirmPush,
  type Outgoing as DavOutgoing,
  type DavRequest,
  type DavResponse,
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
  multigetBody,
  newSyncState,
  type Pull,
  parseMultistatus,
  planListing,
  planPush,
  planSync,
  principalBody,
  principalHref,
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

/** Where the settings page sends users whose CalDAV server does not allow this site. */
export const CORS_HELP = "https://github.com/host39/taskies/blob/main/docs/sync.md#caldav";

/** One synced task calendar and the project it maps to. */
export type Calendar = { projectId: string; name: string; state: SyncState };

/** What a CalDAV account keeps in `state`. */
export type CaldavState = { calendars: Calendar[] };

/** Multiget batch size (`docs/sync.md`). */
const BATCH = 100;

export function readState(state: unknown): CaldavState {
  const calendars = (state as Partial<CaldavState> | null)?.calendars;
  return { calendars: Array.isArray(calendars) ? calendars : [] };
}

/** The starting state for the calendars picked when the account is added. */
export function startState(picked: { calendar: Collection; projectId: string }[]): CaldavState {
  return {
    calendars: picked.map(({ calendar, projectId }) => ({
      projectId,
      name: calendar.name,
      state: newSyncState(canonicalHref(calendar.href)),
    })),
  };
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
 * Finds the user's task calendars from a URL: the principal, its calendar home set, and the
 * collections there that hold `VTODO`s.
 */
export async function discover(
  url: string,
  username: string,
  password: string,
  fetcher: Fetch = (input, init) => fetch(input, init)
): Promise<Collection[]> {
  await loadCaldav();
  const client = new Client(fetcher, url, basic(username, password));
  const start = await client.multistatus("PROPFIND", url, { depth: 0, body: principalBody() });
  const principal = principalHref(start);
  let home = homeHref(start);
  if (principal && !home) {
    home = homeHref(
      await client.multistatus("PROPFIND", principal, { depth: 0, body: homeBody() })
    );
  }
  const listing = await client.multistatus("PROPFIND", home ?? url, {
    depth: 1,
    body: calendarsBody(),
  });
  return taskCalendars(listing).map((calendar) => ({
    ...calendar,
    href: canonicalHref(calendar.href),
  }));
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

    for (const calendar of readState(account.state).calendars) {
      const project = snapshot.projects.find((row) => row.id === calendar.projectId);
      const member = project?.account === account.id;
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
      const outgoing = uploads(pending, state, member ? calendar.projectId : null);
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
    // Sections, time entries, project fields and records of other kinds have no CalDAV form:
    // they stay on the device. Tasks outside any synced calendar have nothing to upload.
    // A failed upload keeps its entry for the next run.
    for (const { entry } of changes) if (!uploading.has(entry.id)) done.add(entry.id);
    return {
      state: { calendars } satisfies CaldavState,
      remote,
      meta: [],
      done: [...done],
      warnings,
    };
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
