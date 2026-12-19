import { completeAll, completeTree, type Task } from "@taskies/wasm";
import type { Secret } from "@web/store/types";
import type { Sync } from "@web/sync/engine";
import { History, matches, taskId } from "@web/sync/habits";
import { LinkLock, waitForAccount } from "@web/sync/link-lock";
import {
  type Action,
  adopt,
  attach,
  type Connection,
  exchange,
  project,
  references,
  restore,
  verifyBinding,
} from "@web/sync/link-state";
import { type MilestonesPreview, readMilestonesPreview } from "@web/sync/milestones-preview";
import { projectAccounts } from "@web/sync/outbox";
import { Peer, PeerError, peerBase } from "@web/sync/peer";
import { readState } from "@web/sync/taskies";
import { localDateTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

const prefix = "link:habits:";
type Status = "synced" | "syncing" | "paused" | "error" | "signedOut";
type Request =
  | { server: string; username: string; password: string }
  | { habitId: string; projectId: string }
  | { remove: string }
  | { disconnect: true };
const inactive = () => new PeerError("Sync an unencrypted Taskies account first.");
const different = () => new PeerError("Reconnect using the original server and account.", 403);

function sameAccount(link: Connection, taskies: string, owner: string, server: string) {
  return link.taskies === taskies && link.owner === owner && link.server === server;
}

export class Links {
  private readonly data = new Map<string, Connection>();
  private readonly errors = new Map<string, string>();
  private readonly queue = new Map<string, Promise<unknown>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly encrypting = new Set<string>();
  private stopped = false;
  private readonly plain = new Set<string>();
  private readonly access = new LinkLock((id) => this.cancel(id));
  private readonly blocked = new Set<string>();

  confirm(id: string, plain: boolean) {
    if (plain) {
      this.plain.add(id);
      this.blocked.delete(id);
    } else {
      this.plain.delete(id);
      this.blocked.add(id);
      this.cancel(id);
    }
  }

  async verifyReplacement(id: string, secret: string) {
    await this.latest(id);
    const link = this.data.get(id);
    if (!link) return;
    const url = peerBase(this.sync.account(id)?.url || location.origin);
    if (url !== link.taskies) throw different();
    const owner = await new Peer(url, new AbortController().signal).subject(secret);
    if (owner !== link.owner) throw different();
  }

  private async latest(id: string) {
    const secrets = await this.workspace.deviceSecrets();
    const stored = secrets.find((entry) => entry.id === prefix + id);
    const link = stored && restore(stored.secret);
    if (stored && !link) throw new PeerError("Unable to read the saved link.");
    if (link) this.data.set(id, link);
    else this.data.delete(id);
    if (secrets.find((entry) => entry.id === id)?.secret !== this.sync.secret(id)) {
      this.confirm(id, false);
      throw new PeerError("This account changed in another window. Reload Taskies.");
    }
  }

  constructor(
    private readonly sync: Sync,
    private readonly workspace: Workspace,
    secrets: Secret[],
    private readonly now: () => number,
    private readonly notify: () => void
  ) {
    for (const entry of secrets) {
      if (!entry.id.startsWith(prefix)) continue;
      const link = restore(entry.secret);
      if (link) this.data.set(entry.id.slice(prefix.length), link);
    }
  }

  view(id: string) {
    const link = this.data.get(id);
    if (!link) return;
    const message = this.errors.get(id);
    const status: Status = !link.token
      ? "signedOut"
      : link.paused
        ? "paused"
        : this.queue.has(id)
          ? "syncing"
          : message
            ? "error"
            : "synced";
    const history = new History(
      link.rows.filter((row) => row.kind === "habits"),
      []
    );
    const habits: { id: string; name: string; taskId?: string }[] = [
      ...history.habits.values(),
    ].flatMap(({ id, name, archived }) => {
      const taskId = link.selected.find((item) => item.habitId === id)?.taskId;
      return archived && !taskId ? [] : [{ id, name, taskId }];
    });
    return { server: link.server, status, message, habits };
  }

  private eligible(id: string) {
    const account = this.sync.account(id);
    if (account?.kind !== "taskies" || this.encrypting.has(id) || !this.sync.secret(id))
      return false;
    const state = readState(account.state);
    return !(state.vault || state.off || state.pending || state.rewrite);
  }

  requireDisconnected(id: string) {
    if (this.data.has(id) || this.queue.has(id))
      throw new Error("Disconnect linked apps before enabling encryption.");
  }
  lock(id: string) {
    this.requireDisconnected(id);
    this.encrypting.add(id);
  }
  unlock(id: string) {
    this.encrypting.delete(id);
  }
  check(id: string) {
    if (!this.eligible(id)) this.cancel(id);
  }
  cancel(id: string) {
    this.controllers.get(id)?.abort();
  }
  stop() {
    this.stopped = true;
    this.access.close();
    for (const controller of this.controllers.values()) controller.abort();
  }

  private serialize<T>(id: string, job: (signal: AbortSignal) => Promise<T>) {
    const previous = this.queue.get(id) ?? Promise.resolve();
    const controller = this.controllers.get(id);
    const active = controller && !controller.signal.aborted ? controller : new AbortController();
    this.controllers.set(id, active);
    const result = previous
      .catch(() => undefined)
      .then(async () => {
        active.signal.throwIfAborted();
        return this.access.run(id, active.signal, async () => {
          await this.latest(id);
          active.signal.throwIfAborted();
          return job(active.signal);
        });
      })
      .finally(() => {
        if (this.queue.get(id) === result) {
          this.queue.delete(id);
          this.controllers.delete(id);
          this.notify();
        }
      });
    this.queue.set(id, result);
    this.notify();
    return result;
  }

  private async save(id: string, link?: Connection, tasks: Task[] = []) {
    const key = prefix + id;
    const secrets = link ? { put: [{ id: key, secret: JSON.stringify(link) }] } : { delete: [key] };
    await this.workspace.applyLinked(tasks, secrets);
    if (link) this.data.set(id, link);
    else this.data.delete(id);
    if (link?.rejected)
      this.errors.set(id, "Habits could not save a completion. Check its history.");
    else this.errors.delete(id);
    this.notify();
  }

  private owner(task: Task) {
    const id = projectAccounts(this.workspace.snapshot().projects).get(task.projectId);
    if (!id) return;
    const link = this.data.get(id);
    const item = link?.selected.find((item) => item.taskId === task.id);
    if (link && item && task.links?.some((ref) => matches(ref, link.server, item.habitId)))
      return { id, link, item };
  }

  url(task: Task) {
    if (!task.links?.length) return;
    const owner = this.owner(task);
    if (
      owner &&
      !this.blocked.has(owner.id) &&
      this.eligible(owner.id) &&
      owner.link.token &&
      !owner.link.paused
    ) {
      return `${owner.link.server}/habits/${encodeURIComponent(owner.item.habitId)}`;
    }
  }

  complete(taskId: string, now: number, all: boolean) {
    const task = this.workspace.task(taskId);
    if (!task?.links?.length) return;
    const owner = this.owner(task);
    if (!owner) return;
    if (
      owner.link.paused ||
      !owner.link.token ||
      this.blocked.has(owner.id) ||
      !this.eligible(owner.id)
    )
      throw new Error("Resume the Habits link before completing this task.");
    const { id, item } = owner;
    return this.serialize(id, async (signal) => {
      const link = this.data.get(id);
      if (!link?.token || link.paused || !this.eligible(id)) throw inactive();
      const event = await new History(link.rows, link.pending).mark(item.habitId, now);
      signal.throwIfAborted();
      const current = this.workspace.task(taskId);
      if (!current || this.owner(current)?.item.habitId !== item.habitId) throw different();
      const complete = all ? completeAll : completeTree;
      const { changed } = complete(
        this.workspace.snapshot().tasks,
        taskId,
        now,
        localDateTime(new Date(now))
      );
      const children = changed.filter((t) => t.id !== taskId);
      if (children.some((t) => t.links?.length && this.owner(t)))
        throw new Error("Complete linked subtasks separately.");
      const next = { ...link, pending: [...link.pending, event] };
      const projected = new History(next.rows, next.pending).project(
        link.server,
        item,
        current,
        now
      );
      if (!projected) throw new Error("This habit is unavailable.");
      await this.save(id, next, [projected, ...children]);
    }).then(() => true);
  }

  pair(id: string, server: string, username: string, password: string) {
    return this.run(id, { server: peerBase(server), username, password });
  }
  async previewMilestones(
    id: string,
    server: string,
    username: string,
    password: string
  ): Promise<MilestonesPreview> {
    return this.serialize(id, async (signal) => {
      await this.requirePlain(id, signal, false);
      const identity = await this.identify(id, signal);
      const taskiesToken = this.sync.secret(id);
      const peer = new Peer(server, signal, undefined, "milestones");
      const { token, userId } = await peer.pair(username, password);
      const verify = async () => {
        if ((await peer.subject(token)) !== userId) throw different();
        const current = await this.identify(id, signal);
        if (current.owner !== identity.owner || current.taskies !== identity.taskies)
          throw different();
        if (!this.plain.has(id) || !this.eligible(id)) throw inactive();
      };
      let result: MilestonesPreview;
      try {
        await verify();
        result = await readMilestonesPreview(peer, token, verify, signal);
      } finally {
        if (!signal.aborted) await peer.logout(token).catch(() => undefined);
      }
      signal.throwIfAborted();
      if (!this.eligible(id) || !this.plain.has(id) || this.sync.secret(id) !== taskiesToken)
        throw inactive();
      return result;
    });
  }

  select(id: string, habitId: string, projectId: string) {
    return this.run(id, { habitId, projectId });
  }
  unlink(id: string, remove: string) {
    this.interrupt(id);
    return this.run(id, { remove });
  }
  refresh(id: string) {
    return this.run(id);
  }
  async pause(id: string, paused: boolean) {
    this.interrupt(id);
    await this.serialize(id, async () => {
      const link = this.data.get(id);
      if (link) await this.save(id, { ...link, paused });
    });
    if (!paused) await this.refresh(id);
  }
  async disconnect(id: string, localOnly: boolean) {
    if (!this.data.has(id) && !this.queue.has(id)) {
      await this.latest(id);
      if (!this.data.has(id)) return;
    }
    this.interrupt(id);
    if (localOnly) await this.serialize(id, () => this.save(id));
    else await this.run(id, { disconnect: true });
  }
  interrupt(id: string) {
    this.cancel(id);
    if (!this.stopped) this.access.interrupt(id);
  }

  async local(id: string) {
    if (!this.data.has(id) || this.queue.has(id) || this.stopped || this.blocked.has(id)) return;
    await this.serialize(id, async () => {
      const link = this.data.get(id);
      if (!link?.token || link.paused || !this.eligible(id)) return;
      const draft = { ...link };
      const tasks = project(
        draft,
        (key) => this.workspace.task(key),
        this.ownership(id),
        this.now()
      );
      if (tasks.length) await this.save(id, draft, tasks);
    }).catch(() => this.errors.set(id, "Could not update cached habits."));
  }

  async scheduled(id: string) {
    const link = this.data.get(id);
    if (!link?.token || link.paused || this.queue.has(id) || !this.eligible(id) || this.stopped)
      return;
    if (!this.plain.has(id)) return;
    await this.run(id, undefined, true).catch(() => this.local(id));
  }

  private async requirePlain(id: string, signal: AbortSignal, scheduled: boolean) {
    if (this.stopped || !this.eligible(id)) throw inactive();
    if (!scheduled) await waitForAccount(this.sync.run(id, true), signal);
    signal.throwIfAborted();
    if (
      !this.plain.has(id) ||
      !this.eligible(id) ||
      this.sync.getState().status[id]?.status !== "synced"
    )
      throw inactive();
  }

  private run(id: string, request?: Request, scheduled = false) {
    return this.serialize(id, async (signal) => {
      try {
        await this.requirePlain(id, signal, scheduled);
        await this.transfer(id, signal, request);
      } catch (error) {
        if (signal.aborted) throw new Error("The link operation was canceled.");
        throw await this.failed(id, error, request);
      }
    });
  }

  private async failed(id: string, error: unknown, request?: Request) {
    const failure =
      error instanceof PeerError
        ? error
        : new PeerError("Could not sync Habits. Check the connection and retry.");
    const link = this.data.get(id);
    if (link && !(request && "server" in request)) {
      const pause = failure.status === 403 || !!(request && "disconnect" in request);
      if (failure.status === 401 || pause) {
        const stopped =
          failure.status === 401 ? { ...link, token: undefined } : { ...link, paused: true };
        this.data.set(id, stopped);
        await this.save(id, stopped);
      }
    }
    this.errors.set(id, failure.message);
    return failure;
  }

  private async identify(id: string, signal: AbortSignal) {
    const account = this.sync.account(id);
    const secret = this.sync.secret(id);
    if (!account || !secret) throw inactive();
    const taskies = peerBase(account.url || location.origin);
    const owner = await new Peer(taskies, signal).subject(secret).catch(() => {
      throw inactive();
    });
    signal.throwIfAborted();
    if (!this.eligible(id) || this.sync.secret(id) !== secret) throw inactive();
    return { taskies, owner };
  }

  private async transfer(id: string, signal: AbortSignal, request?: Request) {
    const previous = this.data.get(id);
    const pair = request && "server" in request ? request : undefined;
    const server = pair?.server ?? previous?.server;
    if (!server || previous?.paused) throw inactive();
    const { taskies, owner } = await this.identify(id, signal);
    if (previous && !sameAccount(previous, taskies, owner, server)) throw different();
    const peer = new Peer(server, signal);
    const session = pair ? await peer.pair(pair.username, pair.password) : undefined;
    const token = session?.token ?? previous?.token;
    if (!token) throw inactive();
    if (!session) await peer.enabled();
    try {
      await this.exchange(
        id,
        signal,
        request,
        peer,
        token,
        { server, taskies, owner },
        session?.userId
      );
    } catch (error) {
      if (session && !signal.aborted) await peer.logout(token).catch(() => undefined);
      throw error;
    }
  }

  private async exchange(
    id: string,
    signal: AbortSignal,
    request: Request | undefined,
    peer: Peer,
    token: string,
    identity: { server: string; taskies: string; owner: string },
    signedIn?: string
  ) {
    const previous = this.data.get(id);
    const { server, taskies, owner } = identity;
    const userId = await peer.subject(token);
    if ((previous && previous.userId !== userId) || (signedIn && signedIn !== userId)) {
      throw different();
    }
    const link: Connection = previous
      ? { ...previous, token, selected: [...previous.selected], pending: [...previous.pending] }
      : {
          server,
          taskies,
          owner,
          userId,
          token,
          paused: false,
          rows: [],
          pending: [],
          selected: [],
          cursor: 0,
        };
    await verifyBinding(link, this.workspace.snapshot().tasks, this.ownership(id));
    delete link.rejected;
    await exchange(link, peer, token, link.pending, signal);
    const action = await this.action(id, link, request);
    if (action) await references(link, peer, token, action, signal, this.now());
    signal.throwIfAborted();
    if (!this.plain.has(id) || !this.eligible(id)) throw inactive();
    const owns = this.ownership(id);
    const add = action && "add" in action ? action.add : undefined;
    if (add && !owns(add.projectId)) throw different();
    const tasks = project(link, (key) => this.workspace.task(key), owns, this.now(), add);
    if (action && "disconnect" in action) {
      await this.save(id, undefined, tasks);
      await peer.logout(token).catch(() => undefined);
    } else await this.save(id, link, tasks);
  }

  private ownership(id: string) {
    const accounts = projectAccounts(this.workspace.snapshot().projects);
    return (project: string) => accounts.get(project) === id;
  }

  private async action(
    id: string,
    link: Connection,
    request?: Request
  ): Promise<Action | undefined> {
    await adopt(link, this.workspace.snapshot().tasks, this.ownership(id));
    if (!request || "server" in request) return;
    if (!("habitId" in request)) return request;
    const { habitId, projectId } = request;
    if (!this.ownership(id)(projectId)) throw new PeerError("Choose a project in this account.");
    const key = await taskId(link, habitId);
    const existing = this.workspace.task(key);
    if (existing) {
      if (!this.ownership(id)(existing.projectId))
        throw new PeerError("This task belongs to another account.");
      attach(link, existing, habitId);
    }
    const add = { habitId, taskId: key, projectId };
    link.selected = link.selected.filter((item) => item.habitId !== habitId);
    link.selected.push(add);
    return { add };
  }
}
