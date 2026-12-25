import { completeAll, completeTree, type Task } from "@taskies/wasm";
import { History, matches, taskId } from "@web/sync/habits";
import { different, inactive, sameAccount } from "@web/sync/link-account";
import {
  type Action,
  adopt,
  attach,
  type Connection,
  exchange,
  project,
  references,
  verifyBinding,
} from "@web/sync/link-state";
import { projectAccounts } from "@web/sync/outbox";
import { Peer, PeerError } from "@web/sync/peer";
import { localDateTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

export const habitsPrefix = "link:habits:";

type Status = "synced" | "syncing" | "paused" | "error" | "signedOut";
type Request =
  | { server: string; token: string }
  | { habitId: string; projectId: string }
  | { remove: string }
  | { disconnect: true };

/** Account state is shared with Milestones and can change during a transfer. */
type Accounts = {
  serialize<T>(id: string, job: (signal: AbortSignal) => Promise<T>): Promise<T>;
  requirePlain(id: string, signal: AbortSignal, scheduled: boolean): Promise<void>;
  identify(id: string, signal: AbortSignal): Promise<{ taskies: string; owner: string }>;
  ownership(id: string): (projectId: string) => boolean;
  eligible(id: string): boolean;
  plain(id: string): boolean;
  blocked(id: string): boolean;
};

/** Habits projections and transfers use the same per-account queue as other linked apps. */
export class HabitsLinks {
  private readonly data = new Map<string, Connection>();
  private readonly errors = new Map<string, string>();

  constructor(
    private readonly workspace: Workspace,
    private readonly now: () => number,
    private readonly notify: () => void,
    private readonly accounts: Accounts
  ) {}

  load(id: string, link?: Connection) {
    if (link) this.data.set(id, link);
    else this.data.delete(id);
  }

  get(id: string) {
    return this.data.get(id);
  }

  view(id: string, syncing: boolean) {
    const link = this.data.get(id);
    if (!link) return;
    const message = this.errors.get(id);
    const status: Status = !link.token
      ? "signedOut"
      : link.paused
        ? "paused"
        : syncing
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

  async save(id: string, link?: Connection, tasks: Task[] = []) {
    const key = habitsPrefix + id;
    const secrets = link ? { put: [{ id: key, secret: JSON.stringify(link) }] } : { delete: [key] };
    await this.workspace.applyLinked(tasks, secrets);
    this.load(id, link);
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
      !this.accounts.blocked(owner.id) &&
      this.accounts.eligible(owner.id) &&
      owner.link.token &&
      !owner.link.paused
    ) {
      return `${owner.link.server}/habits/${encodeURIComponent(owner.item.habitId)}`;
    }
  }

  /** Return undefined synchronously for tasks that another link may handle. */
  complete(task: Task, now: number, all: boolean) {
    const taskId = task.id;
    const owner = this.owner(task);
    if (!owner) return;
    if (
      owner.link.paused ||
      !owner.link.token ||
      this.accounts.blocked(owner.id) ||
      !this.accounts.eligible(owner.id)
    )
      throw new Error("Resume the Habits link before completing this task.");
    const { id, item } = owner;
    return this.accounts
      .serialize(id, async (signal) => {
        const link = this.data.get(id);
        if (!link?.token || link.paused || !this.accounts.eligible(id)) throw inactive();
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
      })
      .then(() => true);
  }

  async local(id: string) {
    await this.accounts
      .serialize(id, async () => {
        const link = this.data.get(id);
        if (!link?.token || link.paused || !this.accounts.eligible(id)) return;
        const draft = { ...link };
        const tasks = project(
          draft,
          (key) => this.workspace.task(key),
          this.accounts.ownership(id),
          this.now()
        );
        if (tasks.length) await this.save(id, draft, tasks);
      })
      .catch(() => this.errors.set(id, "Could not update cached habits."));
  }

  run(id: string, request?: Request, scheduled = false) {
    return this.accounts.serialize(id, async (signal) => {
      try {
        await this.accounts.requirePlain(id, signal, scheduled);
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

  private async transfer(id: string, signal: AbortSignal, request?: Request) {
    const previous = this.data.get(id);
    const pair = request && "server" in request ? request : undefined;
    const server = pair?.server ?? previous?.server;
    if (!server || previous?.paused) throw inactive();
    const { taskies, owner } = await this.accounts.identify(id, signal);
    if (previous && !sameAccount(previous, taskies, owner, server)) throw different();
    const peer = new Peer(server, signal);
    const token = pair?.token ?? previous?.token;
    if (!token) throw inactive();
    await peer.enabled();
    await this.exchange(id, signal, request, peer, token, { server, taskies, owner });
  }

  private async exchange(
    id: string,
    signal: AbortSignal,
    request: Request | undefined,
    peer: Peer,
    token: string,
    identity: { server: string; taskies: string; owner: string }
  ) {
    const previous = this.data.get(id);
    const { server, taskies, owner } = identity;
    const userId = await peer.subject(token);
    if (previous && previous.userId !== userId) throw different();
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
    await verifyBinding(link, this.workspace.snapshot().tasks, this.accounts.ownership(id));
    delete link.rejected;
    await exchange(link, peer, token, link.pending, signal);
    const action = await this.action(id, link, request);
    if (action) await references(link, peer, token, action, signal, this.now());
    signal.throwIfAborted();
    if (!this.accounts.plain(id) || !this.accounts.eligible(id)) throw inactive();
    const owns = this.accounts.ownership(id);
    const add = action && "add" in action ? action.add : undefined;
    if (add && !owns(add.projectId)) throw different();
    const tasks = project(link, (key) => this.workspace.task(key), owns, this.now(), add);
    if (action && "disconnect" in action) {
      await this.save(id, undefined, tasks);
      await peer.logout(token).catch(() => undefined);
    } else await this.save(id, link, tasks);
  }

  private async action(
    id: string,
    link: Connection,
    request?: Request
  ): Promise<Action | undefined> {
    await adopt(link, this.workspace.snapshot().tasks, this.accounts.ownership(id));
    if (!request || "server" in request) return;
    if (!("habitId" in request)) return request;
    const { habitId, projectId } = request;
    if (!this.accounts.ownership(id)(projectId))
      throw new PeerError("Choose a project in this account.");
    const key = await taskId(link, habitId);
    const existing = this.workspace.task(key);
    if (existing) {
      if (!this.accounts.ownership(id)(existing.projectId))
        throw new PeerError("This task belongs to another account.");
      attach(link, existing, habitId);
    }
    const add = { habitId, taskId: key, projectId };
    link.selected = link.selected.filter((item) => item.habitId !== habitId);
    link.selected.push(add);
    return { add };
  }
}
