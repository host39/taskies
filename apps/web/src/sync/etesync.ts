// The EteSync adapter (`docs/sync.md`, "EteSync"). An Etebase server keeps everything end-to-end
// encrypted: every task list (collection of type `etebase.vtodo`) becomes a project of the
// account, and each task is an item holding a `VTODO`. The protocol (keys, encryption, the
// MessagePack bodies) is in `@taskies/wasm/etesync`; the VTODO mapping, sync plans and conflict
// rules are CalDAV's (`@taskies/wasm/caldav`), with the item uid as the href and its revision as
// the ETag. This module does the HTTP with `fetch`.
//
// The secret store keeps the session: the token, the main key (to sign in again without the
// password when the token expires) and the account key, all of which open the user's data.

import { createProject, type Label, type Project, type Task } from "@taskies/wasm";
import {
  confirmPush,
  type DavRequest,
  type DavResponse,
  loadCaldav,
  type Mapping,
  mergePull,
  newSyncState,
  type Pulled,
  planPush,
  resolveConflict,
  type SyncState,
} from "@taskies/wasm/caldav";
import {
  challengeBody,
  createList,
  type EtesyncItem,
  type EtesyncList,
  itemBody,
  listBody,
  loadEtesync,
  loginBody,
  NOT_INIT,
  newSalt,
  readChallenge,
  readItem,
  readItems,
  readLists,
  readLogin,
  readRefusal,
  type Session,
  signupBody,
  type Upload,
  updateList,
} from "@taskies/wasm/etesync";
import { newId } from "@web/ids";
import { log } from "@web/logging";
import { type Change, syncKey } from "@web/store/types";
import { etesyncKey } from "@web/sync/passphrase/stretch";
import { accountRequest } from "@web/sync/request";
import {
  type Adapter,
  type Fetch,
  type Outgoing,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";
import { colorHex } from "@web/views/colors";

/** Where the settings page sends users whose EteSync server cannot be reached. */
export const ETESYNC_HELP = "https://github.com/host39/taskies/blob/main/docs/sync.md#etesync";

/** Items asked for per page. */
const PAGE = 100;

/** What the secret store keeps for an EteSync account (Base64 keys). */
export type EtesyncSecret = { token: string; mainKey: string; accountKey: string };

/**
 * One synced task list and the project it maps to. `name` and `color` are what was last written
 * to the list or read from it; `etag` is the revision of the list's own item. `state.syncToken`
 * holds the list's item `stoken`.
 */
export type EteList = {
  projectId: string;
  uid: string;
  etag: string;
  key: string;
  name: string;
  color?: string;
  readOnly?: boolean;
  state: SyncState;
};

/** What an EteSync account keeps in `state`: the lists and the `stoken` of the list listing. */
export type EtesyncState = { stoken?: string; lists: EteList[] };

export function readState(state: unknown): EtesyncState {
  const read = state as Partial<EtesyncState> | null;
  const lists = Array.isArray(read?.lists) ? read.lists : [];
  return typeof read?.stoken === "string" ? { stoken: read.stoken, lists } : { lists };
}

export function readSecret(secret: string | undefined): EtesyncSecret | undefined {
  if (!secret) return undefined;
  try {
    const read = JSON.parse(secret) as Partial<EtesyncSecret>;
    if (
      typeof read.token === "string" &&
      typeof read.mainKey === "string" &&
      typeof read.accountKey === "string"
    ) {
      return { token: read.token, mainKey: read.mainKey, accountKey: read.accountKey };
    }
  } catch {
    // Not a session: sign in again.
  }
  return undefined;
}

/** The API base of a server URL, with a trailing slash. */
function apiBase(url: string): string {
  return `${url.replace(/\/+$/, "")}/api/v1/`;
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function zone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** HTTP for one server: MessagePack in and out, the token when there is one. */
class Client {
  constructor(
    private readonly fetcher: Fetch,
    private readonly url: string,
    public token?: string
  ) {}

  async send(method: string, path: string, body?: Uint8Array): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/msgpack" };
    if (body) headers["content-type"] = "application/msgpack";
    if (this.token) headers.authorization = `Token ${this.token}`;
    try {
      return await accountRequest(this.fetcher, `${apiBase(this.url)}${path}`, {
        method,
        headers,
        body: body as BodyInit | undefined,
      });
    } catch {
      throw new SyncError(
        "The EteSync server cannot be reached from this browser. It may be offline, or it does not allow this site (CORS).",
        typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "error",
        undefined,
        ETESYNC_HELP
      );
    }
  }

  /** A request that must succeed; its body. */
  async call(method: string, path: string, body?: Uint8Array): Promise<Uint8Array> {
    const response = await this.send(method, path, body);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.ok) return bytes;
    throw refused(response.status, bytes);
  }
}

/** A server refusal as an error, with the server's own words when it sent some. */
function refused(status: number, body: Uint8Array): SyncError {
  const refusal = body.length ? readRefusal(body) : undefined;
  const detail = refusal?.detail ? `: ${refusal.detail}` : "";
  if (status === 401) {
    return new SyncError(`The EteSync server refused the sign-in${detail}.`, "signedOut");
  }
  return new SyncError(`The EteSync server answered ${status}${detail}.`, "error");
}

/** Signs in with the main key: the challenge, then the signed response. */
async function login(
  client: Client,
  url: string,
  username: string,
  key: (salt: string) => Promise<string>
): Promise<EtesyncSecret> {
  client.token = undefined;
  const response = await client.send(
    "POST",
    "authentication/login_challenge/",
    challengeBody(username)
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok) {
    const refusal = bytes.length ? readRefusal(bytes) : undefined;
    if (refusal?.code === NOT_INIT) return signup(client, username, key);
    throw refused(response.status, bytes);
  }
  const challenge = readChallenge(bytes);
  const mainKey = await key(challenge.salt);
  const answer = await client.call(
    "POST",
    "authentication/login/",
    loginBody(mainKey, username, challenge.challenge, host(url))
  );
  return session(readLogin(mainKey, answer), mainKey);
}

/** Sets up a user the server knows but has not set up, as every EteSync client does. */
async function signup(
  client: Client,
  username: string,
  key: (salt: string) => Promise<string>
): Promise<EtesyncSecret> {
  const salt = newSalt();
  const mainKey = await key(salt);
  const answer = await client.call(
    "POST",
    "authentication/signup/",
    signupBody(mainKey, username, "init@localhost", salt)
  );
  return session(readLogin(mainKey, answer), mainKey);
}

function session(read: Session, mainKey: string): EtesyncSecret {
  return { token: read.token, mainKey, accountKey: read.accountKey };
}

/**
 * Signs in with the password (its key worked out in a worker) and returns the secret to store.
 * A user the server knows but has not set up is set up, like other EteSync clients do.
 */
export async function connect(
  url: string,
  username: string,
  password: string,
  fetcher: Fetch = (input, init) => fetch(input, init)
): Promise<EtesyncSecret> {
  await loadEtesync();
  const client = new Client(fetcher, url);
  return login(client, url, username, (salt) => etesyncKey(salt, password));
}

/** The uploads for one list: tasks of its project, and deletions of tasks it holds. */
function uploads(
  pending: Outgoing[],
  state: SyncState,
  projectId: string
): { entry: Outgoing["entry"]; change: { taskId: string; task?: Task } }[] {
  const known = new Set(Object.values(state.items).map((item) => item.taskId));
  return pending.flatMap(({ entry, data }) => {
    const task = data as Task | null;
    if (task && task.projectId === projectId) {
      return [{ entry, change: { taskId: entry.record, task } }];
    }
    return known.has(entry.record) ? [{ entry, change: { taskId: entry.record } }] : [];
  });
}

/** A task change of a project whose list could not be made: it waits for the next run. */
function held(kind: string, data: unknown, waiting: Set<string>): boolean {
  const project = (data as Task | null)?.projectId;
  return kind === "tasks" && project !== undefined && waiting.has(project);
}

/** An item as CalDAV's merge reads a resource. */
function resource(item: EtesyncItem): DavResponse {
  return {
    href: item.uid,
    etag: item.etag,
    data: item.content,
    collection: false,
    calendar: false,
    components: [],
    readOnly: false,
  };
}

type Listed = { stoken?: string; lists: EtesyncList[]; removed: string[] };

type Run = {
  client: Client;
  secret: EtesyncSecret;
  remote: Change;
  labels: Label[];
  warnings: string[];
  done: (taskId: string) => void;
  now: number;
};

/** The items of a page as CalDAV's merge reads them: written ones and deleted uids. */
function sort(items: EtesyncItem[], context: Run): { fetched: DavResponse[]; removed: string[] } {
  const fetched: DavResponse[] = [];
  const removed: string[] = [];
  for (const item of items) {
    if (item.error) {
      log("warn", "web.sync.etesync.item.unreadable", { error: item.error });
      context.warnings.push(`A task could not be read: ${item.error}.`);
    } else if (item.deleted) {
      removed.push(item.uid);
    } else {
      fetched.push(resource(item));
    }
  }
  return { fetched, removed };
}

/** Adds what a merge brought in to the run's changes. */
function take(pulled: Pulled, context: Run): void {
  for (const task of pulled.tasks) remoteRow(context.remote, "tasks", task.id, task);
  for (const id of pulled.deleted) remoteRow(context.remote, "tasks", id, null);
  for (const label of pulled.labels) {
    remoteRow(context.remote, "labels", label.id, label);
    context.labels.push(label);
  }
  for (const id of pulled.dropped) context.done(id);
  for (const error of pulled.errors) {
    context.warnings.push(`A task could not be read: ${error.message}.`);
  }
}

export class EtesyncAdapter implements Adapter {
  constructor(
    private readonly fetcher: Fetch = (input, init) => fetch(input, init),
    private readonly id: () => string = newId
  ) {}

  async run({ account, secret, changes, snapshot, now }: RunInput): Promise<RunOutput> {
    const stored = readSecret(secret);
    if (!stored) throw new SyncError("Sign in to EteSync again to sync.", "signedOut");
    await Promise.all([loadEtesync(), loadCaldav()]);
    const done = new Set<string>();
    const context: Run = {
      client: new Client(this.fetcher, account.url, stored.token),
      secret: stored,
      remote: {},
      labels: [...snapshot.labels],
      warnings: [],
      done: (id) => done.add(syncKey(account.id, "tasks", id)),
      now,
    };
    const start = readState(account.state);
    const listed = await this.listing(context, account, start.stoken);
    const lists = this.reconcile(start.lists, listed, snapshot, account.id, context);
    const waiting = await this.prepare(context, lists, snapshot.projects, account.id);

    const pending = changes.filter(({ entry }) => entry.kind === "tasks");
    const uploading = new Set<string>();
    const synced: EteList[] = [];
    for (const list of lists) {
      const project = snapshot.projects.find((row) => row.id === list.projectId);
      const added = context.remote.projects?.put?.some((row) => row.id === list.projectId);
      // A project moved out of the account leaves its list on the server as it is.
      if (project?.account !== account.id && !added) continue;
      synced.push(
        await this.syncList(context, list, project, {
          pending,
          done,
          pendingIds: pending.map(({ entry }) => entry.record),
          tasks: snapshot.tasks,
          uploading,
        })
      );
    }

    // Other kinds have no EteSync form and stay on the device; a failed upload, and the tasks of
    // a project whose list could not be made, wait for the next run.
    for (const { entry, data } of changes) {
      if (!uploading.has(entry.id) && !held(entry.kind, data, waiting)) done.add(entry.id);
    }
    const state: EtesyncState = listed.stoken
      ? { stoken: listed.stoken, lists: synced }
      : { lists: synced };
    return {
      state,
      remote: context.remote,
      meta: [],
      done: [...done],
      warnings: context.warnings,
      secret: context.secret === stored ? undefined : JSON.stringify(context.secret),
    };
  }

  /**
   * Makes a list for each project that joined the account without one; returns the projects
   * whose list could not be made.
   */
  private async prepare(
    context: Run,
    lists: EteList[],
    projects: Project[],
    account: string
  ): Promise<Set<string>> {
    const waiting = new Set<string>();
    for (const project of projects) {
      if (project.account !== account || project.inbox) continue;
      if (lists.some((list) => list.projectId === project.id)) continue;
      const made = await this.create(context, project);
      if (made) lists.push(made);
      else waiting.add(project.id);
    }
    return waiting;
  }

  /** The lists changed since `stoken`; an expired token signs in again with the main key. */
  private async listing(
    context: Run,
    account: RunInput["account"],
    stoken?: string
  ): Promise<Listed> {
    try {
      return await this.listAll(context, stoken);
    } catch (error) {
      if (!(error instanceof SyncError) || error.status !== "signedOut") throw error;
      const mainKey = context.secret.mainKey;
      context.secret = await login(context.client, account.url, account.username, () =>
        Promise.resolve(mainKey)
      );
      context.client.token = context.secret.token;
      return this.listAll(context, stoken);
    }
  }

  /** One list: its name and colour, then its tasks down and up. */
  private async syncList(
    context: Run,
    start: EteList,
    project: Project | undefined,
    input: {
      pending: Outgoing[];
      done: Set<string>;
      pendingIds: string[];
      tasks: Task[];
      uploading: Set<string>;
    }
  ): Promise<EteList> {
    const list = project ? await this.patch(context, start, project) : start;
    const mapping = (): Mapping => ({
      projectId: list.projectId,
      zone: zone(),
      labels: context.labels,
      now: context.now,
    });
    let state = await this.pull(context, list, {
      mapping,
      local: input.tasks.filter((task) => task.projectId === list.projectId),
      pending: input.pendingIds,
    });
    // A change the pull settled (the server copy was newer) is done: it is not uploaded.
    const open = input.pending.filter(({ entry }) => !input.done.has(entry.id));
    const outgoing = uploads(open, state, list.projectId);
    if (outgoing.length && list.readOnly) {
      // Nothing can be written to it: the changes stay on this device only.
      for (const { change } of outgoing) context.done(change.taskId);
      context.warnings.push(
        `The task list ${list.name} is read only on the server: changes to its tasks stay on this device.`
      );
      return { ...list, state };
    }
    for (const { entry } of outgoing) input.uploading.add(entry.id);
    state = await this.push(
      context,
      { ...list, state },
      outgoing.map(({ change }) => change),
      { mapping, tasks: input.tasks }
    );
    return { ...list, state };
  }

  /** Every page of task lists changed since `stoken`. */
  private async listAll({ client, secret }: Run, start?: string): Promise<Listed> {
    let stoken = start;
    const lists: EtesyncList[] = [];
    const removed: string[] = [];
    for (;;) {
      const query = new URLSearchParams({ limit: String(PAGE) });
      if (stoken) query.set("stoken", stoken);
      const page = readLists(
        secret.accountKey,
        await client.call("POST", `collection/list_multi/?${query}`, listBody(secret.accountKey))
      );
      lists.push(...page.lists);
      removed.push(...page.removed);
      stoken = page.stoken ?? stoken;
      if (page.done) break;
    }
    return { stoken, lists, removed };
  }

  /**
   * Applies the lists that changed on the server: a new list becomes a new project, a renamed
   * one renames its project, and a deleted one (or one the user lost access to) leaves the
   * device with its tasks.
   */
  private reconcile(
    start: EteList[],
    listed: Listed,
    snapshot: RunInput["snapshot"],
    account: string,
    context: Run
  ): EteList[] {
    const byUid = new Map(listed.lists.map((list) => [list.uid, list]));
    const gone = new Set([
      ...listed.removed,
      ...listed.lists.filter((list) => list.deleted).map((list) => list.uid),
    ]);
    const lists: EteList[] = [];
    for (const list of start) {
      if (gone.has(list.uid)) this.drop(list.projectId, snapshot, context);
      else lists.push(this.renamed(list, byUid.get(list.uid), snapshot, context));
    }
    const known = new Set(start.map((list) => list.uid));
    let order = snapshot.projects.reduce((max, project) => Math.max(max, project.order + 1), 0);
    for (const list of listed.lists) {
      if (known.has(list.uid) || list.deleted) continue;
      if (list.error) {
        log("warn", "web.sync.etesync.list.unreadable", { error: list.error });
        context.warnings.push(`A task list could not be read: ${list.error}.`);
        continue;
      }
      lists.push(this.adopt(list, account, order++, context));
    }
    return lists;
  }

  /** A known list as the server has it now; a new name renames its project. */
  private renamed(
    list: EteList,
    changed: EtesyncList | undefined,
    snapshot: RunInput["snapshot"],
    context: Run
  ): EteList {
    if (!changed || changed.error || changed.etag === list.etag) return list;
    const project = snapshot.projects.find((row) => row.id === list.projectId);
    if (project && changed.name && changed.name !== list.name) {
      remoteRow(context.remote, "projects", project.id, {
        ...project,
        name: changed.name,
        updatedAt: context.now,
      });
    }
    return {
      ...list,
      etag: changed.etag,
      name: changed.name || list.name,
      readOnly: changed.readOnly,
    };
  }

  /** A list new to this device becomes a new project of the account. */
  private adopt(list: EtesyncList, account: string, order: number, context: Run): EteList {
    const project = createProject({ name: list.name || "EteSync", order }, this.id(), context.now);
    remoteRow(context.remote, "projects", project.id, { ...project, account });
    return {
      projectId: project.id,
      uid: list.uid,
      etag: list.etag,
      key: list.key,
      name: list.name,
      color: list.color,
      readOnly: list.readOnly,
      state: newSyncState(list.uid),
    };
  }

  /** A list gone from the server takes its project, sections and tasks off the device. */
  private drop(projectId: string, snapshot: RunInput["snapshot"], context: Run): void {
    remoteRow(context.remote, "projects", projectId, null);
    for (const section of snapshot.sections) {
      if (section.projectId === projectId) remoteRow(context.remote, "sections", section.id, null);
    }
    for (const task of snapshot.tasks) {
      if (task.projectId !== projectId) continue;
      remoteRow(context.remote, "tasks", task.id, null);
      context.done(task.id);
    }
  }

  /** Makes the list of a project that joined the account; `undefined` when it failed. */
  private async create(context: Run, project: Project): Promise<EteList | undefined> {
    const color = project.color ? colorHex(project.color) : undefined;
    const made = createList(context.secret.accountKey, project.name, color, context.now);
    try {
      await context.client.call("POST", "collection/", made.body);
    } catch (error) {
      if (error instanceof SyncError && error.status === "signedOut") throw error;
      context.warnings.push(
        `The task list for ${project.name} could not be made on the server (${error instanceof Error ? error.message : error}). Its tasks stay on this device until it can.`
      );
      return undefined;
    }
    return {
      projectId: project.id,
      uid: made.uid,
      etag: made.etag,
      key: made.key,
      name: project.name,
      color: project.color,
      state: newSyncState(made.uid),
    };
  }

  /** Renames or recolours a list whose project changed since it was last written. */
  private async patch(context: Run, list: EteList, project: Project): Promise<EteList> {
    const rename = project.name !== list.name;
    const recolor = list.color !== undefined && project.color !== list.color;
    if ((!rename && !recolor) || list.readOnly) return list;
    const color = project.color ? colorHex(project.color) : undefined;
    const upload = updateList(context.secret.accountKey, list, project.name, color, context.now);
    const response = await context.client.send(
      "POST",
      `collection/${list.uid}/item/transaction/`,
      upload.body
    );
    if (response.ok) {
      return { ...list, etag: upload.etag, name: project.name, color: project.color };
    }
    if (response.status === 401) throw refused(401, new Uint8Array());
    log("warn", "web.sync.etesync.rename.failed", { status: response.status });
    context.warnings.push(
      `The task list for ${project.name} could not be renamed or recoloured on the server (${response.status}). It is tried again at the next sync.`
    );
    return list;
  }

  private async pull(
    context: Run,
    list: EteList,
    input: { mapping: () => Mapping; local: Task[]; pending: string[] }
  ): Promise<SyncState> {
    let state = list.state;
    for (;;) {
      const query = new URLSearchParams({ limit: String(PAGE) });
      if (state.syncToken) query.set("stoken", state.syncToken);
      const page = readItems(
        context.secret.accountKey,
        list.key,
        await context.client.call("GET", `collection/${list.uid}/item/?${query}`)
      );
      const { fetched, removed } = sort(page.items, context);
      const pulled = mergePull(
        state,
        {
          fetch: fetched.map((item) => item.href),
          removed,
          syncToken: page.stoken,
          more: !page.done,
        },
        fetched,
        input.local,
        input.pending,
        input.mapping()
      );
      take(pulled, context);
      state = pulled.state;
      if (page.done) return state;
    }
  }

  private async push(
    context: Run,
    list: EteList,
    outgoing: { taskId: string; task?: Task }[],
    input: { mapping: () => Mapping; tasks: Task[] }
  ): Promise<SyncState> {
    let state = list.state;
    if (!outgoing.length) return state;
    const plan = planPush(state, outgoing, input.mapping());
    for (const id of plan.unchanged) context.done(id);
    for (const request of plan.requests) {
      const { response, upload } = await this.upload(context, list, request);
      if (response.ok) {
        state = confirmPush(state, { ...request, href: upload.uid }, upload.etag);
        context.done(request.taskId);
      } else if (response.status === 409) {
        state = await this.conflict(context, { ...list, state }, request, input);
      } else if (response.status === 401) {
        throw refused(401, new Uint8Array());
      } else {
        context.warnings.push(`A task could not be uploaded (${response.status}).`);
      }
    }
    return state;
  }

  /** The item changed on the server since the last sync: fetch it and let the later change win. */
  private async conflict(
    context: Run,
    list: EteList,
    request: DavRequest,
    input: { mapping: () => Mapping; tasks: Task[] }
  ): Promise<SyncState> {
    const response = await context.client.send(
      "GET",
      `collection/${list.uid}/item/${encodeURIComponent(request.href)}/`
    );
    let current: DavResponse | null = null;
    if (response.ok) {
      const item = readItem(
        context.secret.accountKey,
        list.key,
        new Uint8Array(await response.arrayBuffer())
      );
      if (!item.deleted && !item.error) current = resource(item);
    }
    const local = input.tasks.find((task) => task.id === request.taskId) ?? null;
    const resolved = resolveConflict(
      list.state,
      request,
      current,
      request.method === "DELETE" ? null : local,
      input.mapping()
    );
    let state = resolved.state;
    if (resolved.retry) {
      const again = await this.upload(context, { ...list, state }, resolved.retry);
      if (!again.response.ok) {
        context.warnings.push(`A task could not be uploaded (${again.response.status}).`);
        return state;
      }
      state = confirmPush(state, { ...resolved.retry, href: again.upload.uid }, again.upload.etag);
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

  /** Writes one task item; a request for a new resource makes an item with a new uid. */
  private async upload(
    context: Run,
    list: EteList,
    request: DavRequest
  ): Promise<{ response: Response; upload: Upload }> {
    const known = !request.ifNoneMatch;
    const upload = itemBody(context.secret.accountKey, list.key, {
      uid: known ? request.href : undefined,
      etag: known ? (request.ifMatch ?? undefined) : undefined,
      content: request.method === "DELETE" ? undefined : (request.body ?? undefined),
      name: request.taskId,
      mtime: context.now,
    });
    const response = await context.client.send(
      "POST",
      `collection/${list.uid}/item/transaction/`,
      upload.body
    );
    // Read the body so the connection can be reused.
    await response.arrayBuffer();
    return { response, upload };
  }
}
