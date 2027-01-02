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
  type CurrentChange,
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
  sealedItem?: string;
  state: SyncState;
};

type NewList = { list: EteList; body: number[] };

export type EtesyncState = {
  stoken?: string;
  lists: EteList[];
  creating?: NewList[];
  moveConflicts?: Record<string, string>;
};

export function readState(state: unknown): EtesyncState {
  const read = state as Partial<EtesyncState> | null;
  return {
    ...(typeof read?.stoken === "string" ? { stoken: read.stoken } : {}),
    lists: Array.isArray(read?.lists) ? read.lists : [],
    ...(Array.isArray(read?.creating) ? { creating: read.creating } : {}),
    ...(read?.moveConflicts && typeof read.moveConflicts === "object"
      ? { moveConflicts: read.moveConflicts }
      : {}),
  };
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

function taskIds(state: SyncState): Set<string> {
  return new Set(Object.values(state.items).map((item) => item.taskId));
}

type TaskChange = { taskId: string; task?: Task };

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
  gone: Set<string>;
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
  for (const id of pulled.deleted) context.gone.add(id);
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

  async run(
    { account, secret, changes, snapshot, now }: RunInput,
    current: CurrentChange = () => true
  ): Promise<RunOutput> {
    const stored = readSecret(secret);
    if (!stored) throw new SyncError("Sign in to EteSync again to sync.", "signedOut");
    await Promise.all([loadEtesync(), loadCaldav()]);
    const done = new Set<string>();
    const context: Run = {
      client: new Client(this.fetcher, account.url, stored.token),
      secret: stored,
      remote: {},
      gone: new Set(),
      labels: [...snapshot.labels],
      warnings: [],
      done: (id) => done.add(syncKey(account.id, "tasks", id)),
      now,
    };
    const start = readState(account.state);
    const since = start.lists.some((list) => !list.sealedItem) ? undefined : start.stoken;
    const listed = await this.listing(context, account, since);
    const lists = this.reconcile(start, listed, snapshot, account.id, context);
    const { waiting, creating, staged } = await this.prepare(
      context,
      lists,
      snapshot.projects,
      account.id,
      start.creating ?? []
    );
    const pending = new Map(
      changes
        .filter(({ entry }) => entry.kind === "tasks")
        .map(({ entry, data }) => [entry.record, { entry, task: data as Task | null }])
    );
    const pendingIds = [...pending.keys()];
    const moveConflicts = new Map(
      Object.entries(start.moveConflicts ?? {}).filter(([id, source]) => {
        const task = pending.get(id)?.task;
        return task && task.projectId !== source;
      })
    );
    const synced: EteList[] = [];
    for (const list of lists) {
      const received = context.remote.projects?.put?.find((row) => row.id === list.projectId) as
        | Project
        | undefined;
      const project = received ?? snapshot.projects.find((row) => row.id === list.projectId);
      if (project?.account !== account.id) continue;
      const patched = await this.patch(context, list, project);
      const state = await this.pull(
        {
          ...context,
          done: (id) => {
            const change = pending.get(id);
            if (change && (!change.task || change.task.projectId === list.projectId)) {
              context.done(id);
            }
          },
        },
        patched,
        {
          mapping: () => this.mapping(context, list),
          local: snapshot.tasks.filter((task) => task.projectId === list.projectId),
          pending: pendingIds,
          moved: (id) => {
            const task = pending.get(id)?.task;
            return task !== null && task !== undefined && task.projectId !== list.projectId;
          },
          conflict: (id) => moveConflicts.set(id, list.projectId),
        }
      );
      synced.push({ ...patched, state });
    }

    if (context.gone.size) {
      const remaining = new Set(synced.flatMap((list) => [...taskIds(list.state)]));
      for (const id of context.gone) {
        if (!remaining.has(id)) remoteRow(context.remote, "tasks", id, null);
      }
    }
    const settled = new Set(done);
    const result = await this.writeChanges(
      context,
      synced,
      pending,
      snapshot.tasks,
      current,
      settled,
      moveConflicts
    );
    const destinations = new Set(synced.map((list) => list.projectId));
    for (const { entry } of changes) {
      if (entry.kind !== "tasks") {
        done.add(entry.id);
        continue;
      }
      const task = pending.get(entry.record)?.task;
      if (result.remaining.has(entry.record) || (task && waiting.has(task.projectId))) {
        done.delete(entry.id);
      } else if (!task || !destinations.has(task.projectId) || result.written.has(entry.record)) {
        done.add(entry.id);
      } else {
        done.delete(entry.id);
      }
    }
    if (moveConflicts.size) {
      context.warnings.push(
        "A task changed in its original list during a move. Its server copy was kept. Review the original list before moving the task back."
      );
    }
    const state: EtesyncState = {
      ...(listed.stoken ? { stoken: listed.stoken } : {}),
      lists: synced,
      ...(creating.length ? { creating } : {}),
      ...(moveConflicts.size ? { moveConflicts: Object.fromEntries(moveConflicts) } : {}),
    };
    return {
      state,
      followUp: staged,
      remote: context.remote,
      meta: [],
      done: [...done],
      warnings: context.warnings,
      secret: context.secret === stored ? undefined : JSON.stringify(context.secret),
    };
  }

  private async prepare(
    context: Run,
    lists: EteList[],
    projects: Project[],
    account: string,
    saved: NewList[]
  ): Promise<{ waiting: Set<string>; creating: NewList[]; staged: boolean }> {
    const waiting = new Set<string>();
    const creating: NewList[] = [];
    let staged = false;
    for (const project of projects) {
      if (project.account !== account || project.inbox) continue;
      if (lists.some((list) => list.projectId === project.id)) continue;
      const previous = saved.find(({ list }) => list.projectId === project.id);
      if (previous && (await this.create(context, previous, project.name))) {
        lists.push(previous.list);
        continue;
      }
      waiting.add(project.id);
      creating.push(previous ?? this.stage(context, project));
      staged ||= previous === undefined;
    }
    return { waiting, creating, staged };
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

  private mapping(context: Run, list: EteList): Mapping {
    return { projectId: list.projectId, zone: zone(), labels: context.labels, now: context.now };
  }

  private async writeChanges(
    context: Run,
    lists: EteList[],
    pending: ReadonlyMap<string, { entry: Outgoing["entry"]; task: Task | null }>,
    tasks: Task[],
    current: CurrentChange,
    settled: ReadonlySet<string>,
    moveConflicts: Map<string, string>
  ): Promise<{ written: Set<string>; remaining: Set<string> }> {
    const written = new Set<string>();
    const remaining = new Set(moveConflicts.keys());
    const records = new Map(lists.map((list) => [list.uid, taskIds(list.state)]));
    const copies = new Map<string, number>();
    for (const ids of records.values()) {
      for (const id of ids) copies.set(id, (copies.get(id) ?? 0) + 1);
    }
    const byProject = new Map<string, TaskChange[]>();
    for (const { entry, task } of pending.values()) {
      if (!task || moveConflicts.has(entry.record)) continue;
      if (settled.has(entry.id)) {
        written.add(entry.record);
        continue;
      }
      const updates = byProject.get(task.projectId) ?? [];
      updates.push({ taskId: entry.record, task });
      byProject.set(task.projectId, updates);
    }

    for (const list of lists) {
      const outgoing = byProject.get(list.projectId) ?? [];
      if (outgoing.length && list.readOnly) {
        this.readOnly(context, list);
        for (const { taskId } of outgoing) {
          const here = records.get(list.uid)?.has(taskId) ? 1 : 0;
          if ((copies.get(taskId) ?? 0) === here) written.add(taskId);
        }
        continue;
      }
      list.state = await this.push({ ...context, done: (id) => written.add(id) }, list, outgoing, {
        mapping: () => this.mapping(context, list),
        tasks,
      });
    }

    // One outbox entry covers both halves of a move. Keep the original until the destination
    // write succeeds, and keep the entry until every original is gone.
    for (const list of lists) {
      const outgoing: TaskChange[] = [];
      for (const id of records.get(list.uid) ?? []) {
        const change = pending.get(id);
        if (!change || change.task?.projectId === list.projectId) continue;
        if (!change.task && settled.has(change.entry.id)) continue;
        if ((!change.task || written.has(id)) && current(change.entry)) {
          outgoing.push({ taskId: id });
        } else {
          remaining.add(id);
        }
      }
      if (outgoing.length && list.readOnly) {
        this.readOnly(context, list);
        for (const { taskId } of outgoing) {
          if (pending.get(taskId)?.task) remaining.add(taskId);
        }
        continue;
      }
      const deleted = new Set<string>();
      list.state = await this.push({ ...context, done: (id) => deleted.add(id) }, list, outgoing, {
        mapping: () => this.mapping(context, list),
        tasks,
        moving: (id) => Boolean(pending.get(id)?.task),
        onMoveConflict: (id) => moveConflicts.set(id, list.projectId),
      });
      const known = taskIds(list.state);
      for (const { taskId } of outgoing) {
        if (!deleted.has(taskId) || (pending.get(taskId)?.task && known.has(taskId))) {
          remaining.add(taskId);
        }
      }
    }
    return { written, remaining };
  }

  private readOnly(context: Run, list: EteList): void {
    context.warnings.push(
      `The task list ${list.name} is read only on the server: changes to its tasks stay on this device.`
    );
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
    start: EtesyncState,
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
    for (const list of start.lists) {
      if (gone.has(list.uid)) this.drop(list.projectId, snapshot, context);
      else lists.push(this.renamed(list, byUid.get(list.uid), snapshot, context));
    }
    const known = new Set(start.lists.map((list) => list.uid));
    const creating = new Map((start.creating ?? []).map(({ list }) => [list.uid, list]));
    let order = snapshot.projects.reduce((max, project) => Math.max(max, project.order + 1), 0);
    for (const list of listed.lists) {
      if (known.has(list.uid) || list.deleted) continue;
      if (list.error) {
        log("warn", "web.sync.etesync.list.unreadable", { error: list.error });
        context.warnings.push(`A task list could not be read: ${list.error}.`);
        continue;
      }
      const saved = creating.get(list.uid);
      if (saved && saved.key === list.key) {
        lists.push({
          ...saved,
          etag: list.etag,
          readOnly: list.readOnly,
          sealedItem: list.sealedItem,
        });
      } else {
        lists.push(this.adopt(list, account, order++, context));
      }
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
    if (!changed || changed.error) return list;
    if (changed.etag === list.etag) return { ...list, sealedItem: changed.sealedItem };
    const project = snapshot.projects.find((row) => row.id === list.projectId);
    if (project?.name === list.name && changed.name && changed.name !== list.name) {
      remoteRow(context.remote, "projects", project.id, {
        ...project,
        name: changed.name,
        updatedAt: context.now,
      });
    }
    return {
      ...list,
      etag: changed.etag,
      sealedItem: changed.sealedItem,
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
      color: project.color,
      readOnly: list.readOnly,
      sealedItem: list.sealedItem,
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
      context.gone.add(task.id);
      context.done(task.id);
    }
  }

  private stage(context: Run, project: Project): NewList {
    const color = project.color ? colorHex(project.color) : undefined;
    const made = createList(context.secret.accountKey, project.name, color, context.now);
    return {
      body: Array.from(made.body),
      list: {
        projectId: project.id,
        uid: made.uid,
        etag: made.etag,
        key: made.key,
        name: project.name,
        color: project.color,
        state: newSyncState(made.uid),
      },
    };
  }

  private async create(context: Run, prepared: NewList, name: string): Promise<boolean> {
    try {
      await context.client.call("POST", "collection/", Uint8Array.from(prepared.body));
      return true;
    } catch (error) {
      if (error instanceof SyncError && error.status === "signedOut") throw error;
      context.warnings.push(
        `The task list for ${name} could not be made on the server (${error instanceof Error ? error.message : error}). Its tasks stay on this device until it can.`
      );
      return false;
    }
  }

  /** Renames or recolours a list whose project changed since it was last written. */
  private async patch(context: Run, list: EteList, project: Project): Promise<EteList> {
    const rename = project.name !== list.name;
    const localColor = list.color?.startsWith("#") ? undefined : list.color;
    const recolor = project.color !== localColor;
    if ((!rename && !recolor) || list.readOnly || !list.sealedItem) return list;
    const color = project.color ? colorHex(project.color) : undefined;
    const upload = updateList({
      accountKey: context.secret.accountKey,
      listKey: list.key,
      sealedItem: list.sealedItem,
      name: project.name,
      color,
      mtime: context.now,
      recolor,
    });
    const response = await context.client.send(
      "POST",
      `collection/${list.uid}/item/transaction/`,
      upload.body
    );
    if (response.ok) {
      return {
        ...list,
        etag: upload.etag,
        name: project.name,
        color: project.color,
        sealedItem: undefined,
      };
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
    input: {
      mapping: () => Mapping;
      local: Task[];
      pending: string[];
      moved: (id: string) => boolean;
      conflict: (id: string) => void;
    }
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
      for (const [href, entry] of Object.entries(pulled.state.items)) {
        const previous = state.items[href];
        if (input.moved(entry.taskId) && previous?.etag !== entry.etag) {
          input.conflict(entry.taskId);
        }
      }
      pulled.tasks = pulled.tasks.filter((task) => !input.moved(task.id));
      take(pulled, context);
      state = pulled.state;
      if (page.done) return state;
    }
  }

  private async push(
    context: Run,
    list: EteList,
    outgoing: { taskId: string; task?: Task }[],
    input: {
      mapping: () => Mapping;
      tasks: Task[];
      moving?: (id: string) => boolean;
      onMoveConflict?: (id: string) => void;
    }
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
    input: {
      mapping: () => Mapping;
      tasks: Task[];
      moving?: (id: string) => boolean;
      onMoveConflict?: (id: string) => void;
    }
  ): Promise<SyncState> {
    const response = await context.client.send(
      "GET",
      `collection/${list.uid}/item/${encodeURIComponent(request.href)}/`
    );
    if (response.status === 401) throw refused(401, new Uint8Array());
    if (!response.ok && response.status !== 404) {
      context.warnings.push(`A task conflict could not be checked (${response.status}).`);
      return list.state;
    }
    let current: DavResponse | null = null;
    if (response.ok) {
      const item = readItem(
        context.secret.accountKey,
        list.key,
        new Uint8Array(await response.arrayBuffer())
      );
      if (item.error || item.uid !== request.href) {
        context.warnings.push("A task conflict could not be checked.");
        return list.state;
      }
      if (!item.deleted) current = resource(item);
    }
    if (current && input.moving?.(request.taskId)) {
      if (current.etag !== request.ifMatch) input.onMoveConflict?.(request.taskId);
      return list.state;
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
