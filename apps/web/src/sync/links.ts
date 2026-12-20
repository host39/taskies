import type { SyncRecord } from "@taskies/contracts";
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
import {
  type CompletionSource,
  completionPush,
  decideCompletion,
  eligibleMilestonesCompletion,
  type PendingCompletion,
} from "@web/sync/milestones-completion";
import { deletionDirection } from "@web/sync/milestones-deletion";
import {
  type NotesDraft,
  notesPush,
  supportsMilestonesNotes,
  unsupportedNotes,
} from "@web/sync/milestones-notes";
import {
  createdTaskId,
  linkedToHabits,
  type MilestonesBinding,
  type MilestonesDetails,
  type MilestonesLinkState,
  type MilestonesPair,
  milestoneCreationId,
  milestonesPairPrefix,
  readPairedTask,
  reciprocalChange,
  reflectLocal,
  restoreMilestonesLink,
  storeMilestonesLink,
} from "@web/sync/milestones-pairing";
import {
  choosePlanning,
  type PlanningDraft,
  type PlanningField,
  planningInput,
  planningProjectionPatch,
  planningPush,
  planningView,
  samePlanning,
} from "@web/sync/milestones-planning";
import { type MilestonesPreview, readMilestonesPreview } from "@web/sync/milestones-preview";
import {
  type OccurrenceEdit,
  pendingOccurrence,
  recurrencePush,
  recurringLink,
} from "@web/sync/milestones-recurrence";
import {
  chooseLinkedText,
  chooseTitle,
  type TitleDraft,
  type TitleSource,
  titlePush,
} from "@web/sync/milestones-title";
import { projectAccounts } from "@web/sync/outbox";
import { Peer, PeerError, peerBase } from "@web/sync/peer";
import { readState } from "@web/sync/taskies";
import { localDateTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";
import { z } from "zod";

const prefix = "link:habits:";
type MilestonesSelection = { owner: string; admitToProject?: boolean } & (
  | { localId: string; remoteId: string }
  | { projectId: string; remoteId: string }
  | { localId: string; remoteProjectId: string }
);
type MilestonesCommit = {
  task?: Task;
  removeLocalId?: string;
  syncConfirmed?: boolean;
};
type Status = "synced" | "syncing" | "paused" | "error" | "signedOut";
type Request =
  | { server: string; username: string; password: string }
  | { habitId: string; projectId: string }
  | { remove: string }
  | { disconnect: true };
const inactive = () => new PeerError("Sync an unencrypted Taskies account first.");
const different = () => new PeerError("Reconnect using the original server and account.", 403);

function confirmsMilestonesCompletion(pair: MilestonesPair, done: boolean) {
  const { incoming, pending } = pair.completion ?? {};
  return incoming?.done === done || (pending !== undefined && (pending.localAt !== null) === done);
}

function notesUnsupported(taskies: string, milestones?: string) {
  if (
    !supportsMilestonesNotes(taskies) ||
    (milestones !== undefined && !supportsMilestonesNotes(milestones))
  )
    return unsupportedNotes;
}

function milestoneProjectId(data: unknown) {
  const projection = z.object({ projectId: z.string() }).safeParse(data);
  return projection.data?.projectId;
}

function requireMilestonesLabelLinks(
  local: string | undefined,
  remote: string | undefined,
  labelId: string,
  remoteId: string,
  action: "pair" | "add"
) {
  if ((local && local !== remoteId) || (remote && remote !== labelId))
    throw new PeerError("One selected label is already paired with another label.");
  if (action === "add" && (!local || !remote))
    throw new PeerError("Finish linking these same two labels before adding the label.");
}

function sameAccount(
  link: Pick<Connection, "taskies" | "owner" | "server">,
  taskies: string,
  owner: string,
  server: string
) {
  return link.taskies === taskies && link.owner === owner && link.server === server;
}

export class Links {
  private readonly data = new Map<string, Connection>();
  private readonly milestones = new Map<string, MilestonesLinkState>();
  private readonly milestoneDetails = new Map<string, Map<string, MilestonesDetails>>();
  private readonly timeWarnings = new Map<string, string>();
  private readonly deletionWarnings = new Map<string, string>();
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
      this.milestoneDetails.delete(id);
      this.blocked.add(id);
      this.cancel(id);
    }
  }

  async verifyReplacement(id: string, secret: string) {
    await this.latest(id);
    const link = this.data.get(id) ?? this.milestones.get(id)?.binding;
    if (!link) return;
    const url = peerBase(this.sync.account(id)?.url || location.origin);
    if (url !== link.taskies) throw different();
    const owner = await new Peer(url, new AbortController().signal).subject(secret);
    if (owner !== link.owner) throw different();
  }

  private async latest(id: string) {
    const secrets = await this.workspace.deviceSecrets();
    const milestone = secrets.find((entry) => entry.id === milestonesPairPrefix + id);
    const state = milestone && restoreMilestonesLink(milestone.secret, peerBase);
    if (milestone && !state) throw new PeerError("Unable to read the saved Milestones links.");
    if (state) this.milestones.set(id, state);
    else this.milestones.delete(id);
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
      if (entry.id.startsWith(milestonesPairPrefix)) {
        const state = restoreMilestonesLink(entry.secret, peerBase);
        if (state) this.milestones.set(entry.id.slice(milestonesPairPrefix.length), state);
      } else if (entry.id.startsWith(prefix)) {
        const link = restore(entry.secret);
        if (link) this.data.set(entry.id.slice(prefix.length), link);
      }
    }
  }

  private milestonesPairs(id: string) {
    return this.milestones.get(id)?.pairs ?? [];
  }

  private milestonesPair(id: string, localId?: string) {
    const pairs = this.milestonesPairs(id);
    return localId === undefined ? pairs[0] : pairs.find((pair) => pair.localId === localId);
  }

  private showMilestonesDetails(id: string, localId: string, details: MilestonesDetails) {
    const rows = this.milestoneDetails.get(id) ?? new Map<string, MilestonesDetails>();
    rows.set(localId, details);
    this.milestoneDetails.set(id, rows);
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
    if (this.data.has(id) || this.milestones.has(id) || this.queue.has(id))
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

  milestonesUrl(task: Task) {
    const id = projectAccounts(this.workspace.snapshot().projects).get(task.projectId);
    if (!id || !this.eligible(id)) return;
    const pair = this.milestonesPair(id, task.id);
    if (
      pair &&
      !pair.pending &&
      task.links?.some(
        (link) =>
          link.app === "milestones" && link.server === pair.server && link.id === pair.remoteId
      )
    ) {
      return `${pair.server}/#/tasks/${encodeURIComponent(pair.remoteId)}`;
    }
  }

  complete(taskId: string, now: number, all: boolean) {
    const task = this.workspace.task(taskId);
    if (!task?.links?.length) return;
    const owner = this.owner(task);
    if (!owner) return this.completeOccurrence(task, now);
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

  private completeOccurrence(task: Task, now: number) {
    if (!recurringLink(task)) return;
    const { projects, tasks } = this.workspace.snapshot();
    const id = projectAccounts(projects).get(task.projectId);
    if (!id) return;
    if (tasks.some((child) => child.parentId === task.id))
      throw new PeerError("A recurring Milestones link needs a task without subtasks.");
    return this.updateOccurrence(id, task, { local: localDateTime(new Date(now)) }).then(
      (receipt) => {
        this.workspace.rememberUndo({
          label: "Recurring task completed",
          change: {},
          reverse: async () => {
            const current = this.workspace.task(task.id);
            if (!current) throw new PeerError("This Taskies task is unavailable.");
            await this.updateOccurrence(id, current, { undo: receipt });
          },
        });
        return true;
      }
    );
  }

  private updateOccurrence(id: string, task: Task, action: { local: string } | { undo: string }) {
    return this.serialize(id, async (signal) => {
      await waitForAccount(this.sync.idle(id), signal);
      await this.requirePlain(id, signal, false);
      const { taskies, owner } = await this.identify(id, signal);
      const token = this.sync.secret(id);
      if (!token) throw inactive();
      const peer = new Peer(taskies, signal);
      const { key, edit } = await this.occurrenceDraft(id, task, action, owner, token, peer);
      signal.throwIfAborted();
      const clear = () => this.workspace.applyRemote({}, { secrets: { delete: [key] } });
      const accepted = await peer.occurrence(token, task.id, edit).catch(async (error: unknown) => {
        if (error instanceof PeerError && [400, 404, 422].includes(error.status)) await clear();
        throw error;
      });
      await waitForAccount(this.sync.run(id, true), signal);
      await waitForAccount(this.sync.idle(id), signal);
      if (accepted.summary?.id !== edit.id) {
        await clear();
        throw new PeerError("The recurring task changed. Review its date and try again.");
      }
      if ((this.sync.taskSequence(id, task.id) ?? 0) < accepted.seq)
        throw new PeerError(
          "The occurrence was saved. Sync Taskies and retry to refresh the task."
        );
      await clear();
      await this.pushMilestonesRecurrence(id, task.id, signal).catch(() => undefined);
      return edit.id;
    });
  }

  private async occurrenceDraft(
    id: string,
    task: Task,
    action: { local: string } | { undo: string },
    owner: string,
    token: string,
    peer: Peer
  ): Promise<{ key: string; edit: OccurrenceEdit }> {
    const { key, draft } = this.pendingOccurrence(
      await this.workspace.deviceSecrets(),
      id,
      task.id
    );
    if (draft) {
      const undo = "undo" in action ? action.undo : undefined;
      if (draft.owner !== owner || draft.task !== task.id || draft.edit.undo !== undo)
        throw new PeerError("Finish the previous recurring task update first.");
      return { key, edit: draft.edit };
    }
    const current = this.milestonesTask(id, task.id);
    if (!current || current.due?.date !== task.due?.date || current.due?.time !== task.due?.time)
      throw new PeerError("The recurring task changed. Review its date before completing it.");
    const { seq } = await peer.occurrence(token, task.id);
    if (seq !== this.sync.taskSequence(id, task.id))
      throw new PeerError("The recurring task changed. Sync the account and try again.");
    const edit = { id: crypto.randomUUID(), base: seq, ...action };
    const secret = JSON.stringify({ owner, task: task.id, edit });
    await this.workspace.applyRemote({}, { secrets: { put: [{ id: key, secret }] } });
    return { key, edit };
  }

  private pendingOccurrence(secrets: Secret[], id: string, taskId: string) {
    const prefix = `link:occurrence:${id}`;
    const key = `${prefix}:${encodeURIComponent(taskId)}`;
    const pending = secrets.find((secret) => secret.id === key);
    if (pending) return { key, draft: pendingOccurrence.parse(JSON.parse(pending.secret)) };
    const legacy = secrets.find((secret) => secret.id === prefix);
    const draft = legacy && pendingOccurrence.parse(JSON.parse(legacy.secret));
    if (draft?.task === taskId) return { key: prefix, draft };
    return { key, draft: undefined };
  }

  private async pushMilestonesRecurrence(id: string, localId: string, signal: AbortSignal) {
    const pair = this.milestonesPair(id, localId);
    const task = pair && this.milestonesTask(id, pair.localId);
    const token = this.sync.secret(id);
    if (!pair || pair.pending || !task || !recurringLink(task) || !token) return;
    const peer = new Peer(pair.server, signal, undefined, "milestones");
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    if (!capability.recurrenceWrites) return;
    const { summary } = await new Peer(pair.taskies, signal).occurrence(token, pair.localId);
    if (!summary || summary.version <= (pair.recurrenceVersion ?? 0)) return;
    const row = await this.readMilestonesPairTask(id, peer, pair);
    if (!row || !reciprocalChange(pair, row).detail || linkedToHabits(row.data)) return;
    const response = await peer.exchange(
      pair.token,
      0,
      [recurrencePush(pair, row, summary)],
      pair.remoteId
    );
    if (response.accepted.length !== 1)
      throw new PeerError("Milestones declined the recurrence summary.");
    signal.throwIfAborted();
    await this.commitMilestones(
      id,
      { ...pair, recurrenceVersion: summary.version },
      { syncConfirmed: true }
    );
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
      const bound = this.milestones.get(id)?.binding;
      const address = peerBase(server);
      if (bound && !sameAccount(bound, identity.taskies, identity.owner, address))
        throw different();
      const taskiesToken = this.sync.secret(id);
      const peer = new Peer(address, signal, undefined, "milestones");
      const { token, userId, createsTasks, projectPreviews } = await peer.pair(username, password);
      const verify = async () => {
        if ((bound && userId !== bound.userId) || (await peer.subject(token)) !== userId)
          throw different();
        const current = await this.identify(id, signal);
        if (current.owner !== identity.owner || current.taskies !== identity.taskies)
          throw different();
        if (!this.plain.has(id) || !this.eligible(id)) throw inactive();
      };
      let result: MilestonesPreview;
      try {
        await verify();
        result = await readMilestonesPreview(peer, token, verify, signal);
        if (!createsTasks && !projectPreviews) result.projectChoices = [];
      } finally {
        if (!signal.aborted && token !== bound?.token)
          await peer.logout(token).catch(() => undefined);
      }
      signal.throwIfAborted();
      if (!this.eligible(id) || !this.plain.has(id) || this.sync.secret(id) !== taskiesToken)
        throw inactive();
      return {
        ...result,
        owner: userId,
        server: address,
        ...(createsTasks && { createsTasks: true }),
        ...(projectPreviews && { projectPreviews }),
      };
    });
  }

  milestonesProjectView(id: string) {
    const link = this.milestones.get(id);
    return link?.project && { ...link.project, server: link.binding.server };
  }

  pairMilestonesProject(
    id: string,
    address: string,
    username: string,
    password: string,
    selection: { localProjectId: string; remoteProjectId: string; owner?: string }
  ) {
    return this.serialize(id, async (signal) => {
      await this.requirePlain(id, signal, false);
      const identity = await this.identify(id, signal);
      const server = peerBase(address);
      const current = this.milestones.get(id);
      this.validateMilestonesSelection(id, current?.binding, undefined, identity, server);
      if (
        current?.project &&
        (current.project.localProjectId !== selection.localProjectId ||
          current.project.remoteProjectId !== selection.remoteProjectId)
      )
        throw new PeerError("Remove the current project pairing before choosing another.");
      if (!this.ownership(id)(selection.localProjectId))
        throw new PeerError("Choose a project from this Taskies account.");

      const peer = new Peer(server, signal, undefined, "milestones");
      const { token, userId } = await peer.pair(username, password, true);
      const binding = { ...identity, server, token, userId };
      let saved = false;
      try {
        const expectedOwner = current?.binding.userId ?? selection.owner;
        if (!expectedOwner || userId !== expectedOwner) throw different();
        const preview = await this.readScopedMilestonesProject(
          id,
          binding,
          selection.remoteProjectId,
          peer,
          signal
        );
        const remote = preview.projectChoices[0];
        await this.persistMilestones(
          id,
          {
            binding,
            pairs: current?.pairs.map((pair) => ({ ...pair, token })) ?? [],
            project: {
              localProjectId: selection.localProjectId,
              remoteProjectId: remote.id,
              remoteTitle: remote.title,
              lastTaskSyncAt: current?.project?.lastTaskSyncAt,
            },
          },
          []
        );
        saved = true;
      } finally {
        if (!saved && !signal.aborted && token !== current?.binding.token)
          await peer.logout(token).catch(() => undefined);
      }
    });
  }

  previewMilestonesProject(id: string) {
    return this.serialize(id, async (signal) => {
      await this.requirePlain(id, signal, false);
      const link = this.milestones.get(id);
      if (!link?.project || !this.ownership(id)(link.project.localProjectId))
        throw new PeerError("The paired Taskies project is unavailable.");
      const peer = new Peer(link.binding.server, signal, undefined, "milestones");
      const preview = await this.readScopedMilestonesProject(
        id,
        link.binding,
        link.project.remoteProjectId,
        peer,
        signal
      );
      const remote = preview.projectChoices[0];
      if (remote.title !== link.project.remoteTitle) {
        await this.persistMilestones(
          id,
          { ...link, project: { ...link.project, remoteTitle: remote.title } },
          []
        );
      }
      return preview;
    });
  }

  private async readScopedMilestonesProject(
    id: string,
    binding: MilestonesBinding,
    remoteProjectId: string,
    peer: Peer,
    signal: AbortSignal
  ): Promise<MilestonesPreview> {
    const capability = await this.verifyMilestones(id, binding, peer, signal);
    if (!capability.projectPreviews)
      throw new PeerError("This Milestones server does not allow project previews.");
    const preview = await readMilestonesPreview(
      peer,
      binding.token,
      async () => {
        await this.verifyMilestones(id, binding, peer, signal);
      },
      signal,
      remoteProjectId
    );
    if (!preview.projectChoices.some(({ id }) => id === remoteProjectId))
      throw new PeerError("The selected Milestones project is unavailable.");
    return {
      ...preview,
      owner: binding.userId,
      server: binding.server,
      projectPreviews: true,
      ...(capability.pairedTaskCreates && { createsTasks: true }),
    };
  }

  removeMilestonesProject(id: string) {
    return this.serialize(id, async () => {
      const current = this.milestones.get(id);
      if (!current?.project) return;
      const pairs = current.pairs.map((pair) => ({ ...pair, admitted: undefined }));
      await this.persistMilestones(
        id,
        pairs.length ? { binding: current.binding, pairs } : undefined,
        []
      );
    });
  }

  setMilestonesProjectAdmission(id: string, localId: string, admitted: boolean) {
    return this.serialize(id, async (signal) => {
      const pair = this.milestonesPair(id, localId);
      if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
      if (!admitted && !pair.admitted) return;
      if (admitted) {
        await this.requirePlain(id, signal, false);
        const peer = new Peer(pair.server, signal, undefined, "milestones");
        await this.verifyMilestones(id, pair, peer, signal);
        const row = await this.readMilestonesPairTask(id, peer, { ...pair, admitted: true });
        if (
          !reciprocalChange(pair, row).detail ||
          !this.milestonesTask(id, localId)?.links?.some(
            (link) =>
              link.app === "milestones" && link.server === pair.server && link.id === pair.remoteId
          )
        )
          throw new PeerError("Project admission requires both reciprocal task links.");
      }
      await this.commitMilestones(id, {
        ...pair,
        admitted: admitted ? true : undefined,
        deletion: undefined,
      });
      this.setDeletionWarning(id, localId);
    });
  }

  private requireMilestonesProject(id: string, localProjectId?: string, remoteProjectId?: string) {
    const project = this.milestones.get(id)?.project;
    if (
      !project ||
      localProjectId !== project.localProjectId ||
      remoteProjectId !== project.remoteProjectId
    )
      throw new PeerError("Choose items in both paired projects. This task may have moved.");
  }

  private async readMilestonesPairTask(id: string, peer: Peer, pair: MilestonesPair) {
    if (!pair.admitted || pair.pending === "remove") return readPairedTask(peer, pair);
    const project = this.milestones.get(id)?.project;
    const local = this.milestonesTask(id, pair.localId);
    const localProjectId =
      local?.projectId ?? (pair.pending === "add" ? pair.creation?.projectId : undefined);
    this.requireMilestonesProject(id, localProjectId, project?.remoteProjectId);
    const row = await readPairedTask(peer, pair, project?.remoteProjectId);
    this.requireMilestonesProject(id, localProjectId, milestoneProjectId(row?.data));
    return row;
  }

  milestonesView(id: string, localId?: string) {
    const pair = this.milestonesPair(id, localId);
    return pair && this.describeMilestonesPair(id, pair);
  }

  private describeMilestonesPair(id: string, pair: MilestonesPair) {
    const detail = this.milestoneDetails.get(id)?.get(pair.localId);
    const task = this.milestonesTask(id, pair.localId);
    return {
      server: pair.server,
      localId: pair.localId,
      remoteId: pair.remoteId,
      admitted: pair.admitted === true,
      canAdmit:
        !!this.milestones.get(id)?.project &&
        task?.projectId === this.milestones.get(id)?.project?.localProjectId,
      deletionEnabled: !pair.admitted && !!pair.deletion,
      timeEnabled: !!pair.time,
      timeWarning: this.timeWarnings.get(JSON.stringify([id, pair.localId])),
      deletionWarning: this.deletionWarnings.get(JSON.stringify([id, pair.localId])),
      title: task?.title ?? detail?.title ?? pair.creation?.title ?? pair.outbound?.title,
      pending: pair.pending,
      detail,
      canSyncCompletion: !pair.pending && !!task && eligibleMilestonesCompletion(task),
      planning: task && {
        schedule: planningView("schedule", task, detail?.planning, pair.planning?.schedule),
        priority: planningView("priority", task, detail?.planning, pair.planning?.priority),
      },
      canSyncTitle:
        !!task && !!this.milestonesUrl(task) && !task.links?.some((link) => link.app === "habits"),
      notes: task && {
        unsupported: notesUnsupported(task.notes, detail?.notes),
        choice:
          detail &&
          task.notes !== detail.notes &&
          (!!pair.notes?.pending ||
            (pair.notes?.agreed !== task.notes && pair.notes?.agreed !== detail.notes)),
      },
      titleChoice:
        task &&
        detail &&
        task.title !== detail.title &&
        (!!pair.title?.pending ||
          (pair.title?.agreed !== task.title && pair.title?.agreed !== detail.title)),
      completionChoice:
        detail?.completedAt !== undefined &&
        task &&
        (detail.completedAt !== null) !== (task.completedAt !== null) &&
        (pair.completion?.agreed === undefined ||
          !!pair.completion.pending ||
          !!pair.completion.incoming),
    };
  }

  milestonesViews(id: string) {
    return this.milestonesPairs(id).map((pair) => this.describeMilestonesPair(id, pair));
  }

  pairMilestones(
    id: string,
    address: string,
    username: string,
    password: string,
    selected?: MilestonesSelection,
    renewLocalId?: string
  ) {
    return this.serialize(id, async (signal) => {
      await this.requirePlain(id, signal, false);
      const bound = this.milestones.get(id)?.binding;
      const before = selected ? undefined : this.milestonesPair(id, renewLocalId);
      const identity = await this.identify(id, signal);
      const server = peerBase(address);
      this.validateMilestonesSelection(id, bound, selected, identity, server);
      if (!selected && !before) throw new PeerError("This Milestones link is unavailable.");
      const peer = new Peer(server, signal, undefined, "milestones");
      const { token, userId } = await peer.pair(username, password, true);
      const session = { token, userId };
      let saved = false;
      try {
        const expectedOwner = bound?.userId ?? selected?.owner;
        if (
          session.userId !== expectedOwner ||
          (await peer.subject(session.token)) !== expectedOwner
        )
          throw different();
        const draft = await this.startMilestonesPair(
          id,
          identity,
          server,
          session,
          before,
          selected,
          peer
        );
        if (selected) this.requireUnpairedMilestonesTask(id, draft);
        signal.throwIfAborted();
        await this.saveMilestones(id, draft);
        saved = true;
        await this.finishMilestones(id, draft, peer, signal);
      } finally {
        if (!saved && !signal.aborted && session.token !== bound?.token)
          await peer.logout(session.token).catch(() => undefined);
      }
    });
  }

  private validateMilestonesSelection(
    id: string,
    pairing: MilestonesBinding | undefined,
    selected: MilestonesSelection | undefined,
    identity: { taskies: string; owner: string },
    server: string
  ) {
    if (
      pairing &&
      (!sameAccount(pairing, identity.taskies, identity.owner, server) ||
        (selected && selected.owner !== pairing.userId))
    )
      throw different();
    if (
      selected &&
      ("projectId" in selected
        ? !this.ownership(id)(selected.projectId)
        : !this.milestonesTask(id, selected.localId))
    )
      throw new PeerError("Choose a task or project from this Taskies account.");
  }

  private requireUnpairedMilestonesTask(id: string, draft: MilestonesPair) {
    const pairs = this.milestonesPairs(id);
    if (
      pairs.some(
        ({ localId, remoteId }) => localId === draft.localId || remoteId === draft.remoteId
      )
    )
      throw new PeerError("One of the selected tasks already has a Milestones connection.");
  }

  private async startMilestonesPair(
    id: string,
    identity: { taskies: string; owner: string },
    server: string,
    session: { token: string; userId: string },
    before: MilestonesPair | undefined,
    selected: MilestonesSelection | undefined,
    peer: Peer
  ): Promise<MilestonesPair> {
    if (before) return { ...before, token: session.token };
    if (!selected) throw new PeerError("Choose one task from each app.");
    if ("remoteProjectId" in selected) {
      const task = this.milestonesTask(id, selected.localId);
      if (!task) throw new PeerError("This Taskies task is unavailable.");
      this.validateMilestonesAdmission(id, selected, selected.remoteProjectId);
      const draft = await this.startMilestonesCreation(
        { ...identity, ...session, server },
        task,
        selected.remoteProjectId
      );
      return { ...draft, admitted: selected.admitToProject ? true : undefined };
    }
    const { remoteId } = selected;
    const scope = selected.admitToProject ? this.milestones.get(id)?.project : undefined;
    this.validateMilestonesAdmission(id, selected, scope?.remoteProjectId);
    const row = await readPairedTask(
      peer,
      { token: session.token, remoteId },
      scope?.remoteProjectId
    );
    if (!row?.data) throw new PeerError("This Milestones task is unavailable.");
    const localId =
      "localId" in selected
        ? selected.localId
        : await createdTaskId({ owner: identity.owner, server, userId: session.userId }, remoteId);
    const pair: MilestonesPair = {
      ...identity,
      ...session,
      server,
      localId,
      remoteId,
      sequence: row.seq,
      pending: "add",
      admitted: selected.admitToProject ? true : undefined,
    };
    const detail = reciprocalChange(pair, row).detail;
    if ("projectId" in selected) {
      if (!detail) throw new PeerError("This Milestones task is unavailable.");
      return { ...pair, creation: { projectId: selected.projectId, title: detail.title } };
    }
    const task = this.milestonesTask(id, localId);
    if (!task) throw new PeerError("This Taskies task is unavailable.");
    reflectLocal(task, pair, true);
    return pair;
  }

  private validateMilestonesAdmission(
    id: string,
    selected: MilestonesSelection,
    remoteProjectId: string | undefined
  ) {
    if (!selected.admitToProject) return;
    const localProjectId =
      "projectId" in selected
        ? selected.projectId
        : this.milestonesTask(id, selected.localId)?.projectId;
    this.requireMilestonesProject(id, localProjectId, remoteProjectId);
  }

  private async startMilestonesCreation(
    binding: Pick<MilestonesPair, "taskies" | "owner" | "server" | "userId" | "token">,
    task: Task,
    projectId: string
  ): Promise<MilestonesPair> {
    if (!z.uuidv7().safeParse(projectId).success)
      throw new PeerError("Choose a Milestones project.");
    if (!task.title || task.title !== task.title.trim() || Array.from(task.title).length > 160)
      throw new PeerError(
        "Choose a task with a title Milestones can preserve (1 to 160 characters)."
      );
    if (
      !Number.isSafeInteger(task.createdAt) ||
      task.createdAt < 0 ||
      task.createdAt >= 253_402_300_800_000
    )
      throw new PeerError("This Taskies task lacks a valid creation time.");
    const remoteId = await milestoneCreationId(binding, task.id, task.createdAt);
    const pair: MilestonesPair = {
      ...binding,
      localId: task.id,
      remoteId,
      sequence: 0,
      pending: "add",
      outbound: { projectId, title: task.title, createdAt: task.createdAt },
    };
    this.validateOutboundSource(task, pair);
    return pair;
  }

  private validateOutboundSource(task: Task, pair: MilestonesPair) {
    if (
      task.createdAt !== pair.outbound?.createdAt ||
      task.links?.some(
        (link) =>
          link.app === "milestones" && link.server === pair.server && link.id !== pair.remoteId
      )
    )
      throw new PeerError("The selected Taskies task or link changed. Disconnect its link.");
    reflectLocal(task, pair, true);
  }

  refreshMilestones(id: string, remove = false, localId?: string) {
    return this.serialize(id, async (signal) => {
      await this.requirePlain(id, signal, false);
      const pair = this.milestonesPair(id, localId);
      if (!pair) return;
      if (this.milestoneDetails.get(id)?.delete(pair.localId)) this.notify();
      const peer = new Peer(pair.server, signal, undefined, "milestones");
      if (remove) {
        await this.verifyMilestones(id, pair, peer, signal);
        const row = await readPairedTask(peer, pair);
        const removing: MilestonesPair = {
          ...pair,
          sequence: row?.seq ?? pair.sequence,
          pending: "remove",
        };
        signal.throwIfAborted();
        await this.saveMilestones(id, removing);
        await this.finishMilestones(id, removing, peer, signal);
      } else {
        if (pair.deletion && (await this.reconcileMilestonesDeletion(id, pair, signal))) return;
        await this.finishMilestones(id, pair, peer, signal);
        await this.pushMilestonesRecurrence(id, pair.localId, signal);
      }
    });
  }

  reviewMilestonesDeletion(id: string, localId: string) {
    return this.serialize(id, async (signal) => {
      await this.requirePlain(id, signal, false);
      const pair = this.milestonesPair(id, localId);
      if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
      const { states } = await this.readDeletionStates(id, pair, signal);
      const { taskies, milestones } = states;
      if (!taskies || !milestones || taskies.deleted || milestones.deleted)
        throw new PeerError(
          "Review deletion sync while both linked leaf tasks are still available."
        );
      this.requireNoPendingTaskEdit(id, localId);
      await this.commitMilestones(id, {
        ...pair,
        deletion: { taskies: taskies.seq, milestones: milestones.seq },
      });
      this.setDeletionWarning(id, localId);
    });
  }

  disableMilestonesDeletion(id: string, localId: string) {
    return this.serialize(id, async () => {
      const pair = this.milestonesPair(id, localId);
      if (!pair) return;
      await this.commitMilestones(id, { ...pair, deletion: undefined });
      this.setDeletionWarning(id, localId);
    });
  }

  private async readDeletionStates(id: string, pair: MilestonesPair, signal: AbortSignal) {
    if (pair.admitted) throw new PeerError("Project pairing does not synchronize deletions.");
    const peer = new Peer(pair.server, signal, undefined, "milestones");
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    const token = this.sync.secret(id);
    if (!capability.deletionWrites || !token)
      throw new PeerError("This Milestones server has not enabled Taskies deletion sync.");
    const account = new Peer(pair.taskies, signal);
    const ownTarget = { id: pair.localId, server: pair.server, remoteId: pair.remoteId };
    const [taskies, milestones] = await Promise.all([
      account.ownDeletionState(token, ownTarget),
      peer.milestonesDeletionState(pair.token, {
        taskId: pair.remoteId,
        server: pair.taskies,
        id: pair.localId,
      }),
    ]);
    signal.throwIfAborted();
    return { peer, account, token, ownTarget, states: { taskies, milestones } };
  }

  private requireNoPendingTaskEdit(id: string, localId: string) {
    if (this.sync.taskHasPendingChange(id, localId))
      throw new PeerError("Sync the pending Taskies edit before reviewing or applying a deletion.");
  }

  private async reconcileMilestonesDeletion(id: string, pair: MilestonesPair, signal: AbortSignal) {
    if (!pair.deletion || pair.pending || pair.admitted) return false;
    try {
      return await this.applyMilestonesDeletion(id, pair, pair.deletion, signal);
    } catch (error) {
      if (!signal.aborted)
        this.setDeletionWarning(
          id,
          pair.localId,
          error instanceof Error ? error.message : "Could not verify the paired deletion."
        );
      throw error;
    }
  }

  private async applyMilestonesDeletion(
    id: string,
    pair: MilestonesPair,
    reviewed: NonNullable<MilestonesPair["deletion"]>,
    signal: AbortSignal
  ) {
    const { peer, account, token, ownTarget, states } = await this.readDeletionStates(
      id,
      pair,
      signal
    );
    const direction = deletionDirection(reviewed, states);
    this.setDeletionWarning(id, pair.localId);
    if (direction === "live") return false;
    if (direction === "taskies") {
      this.requireNoPendingTaskEdit(id, pair.localId);
      await account.deleteOwnPairedTask(token, ownTarget, reviewed.taskies);
      await waitForAccount(this.sync.run(id, true), signal);
    } else if (direction === "milestones") {
      const response = await peer.exchange(
        pair.token,
        0,
        [
          {
            kind: "tasks",
            id: pair.remoteId,
            base: reviewed.milestones,
            data: null,
            updatedAt: 0,
            deletionFor: { server: pair.taskies, id: pair.localId },
          },
        ],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError("Milestones declined the deletion. Review the remaining task.", 409);
    }
    if (direction !== "settled") {
      const { states: confirmed } = await this.readDeletionStates(id, pair, signal);
      if (deletionDirection(reviewed, confirmed) !== "settled")
        throw new PeerError("Confirm both deletions before clearing the connection.");
    }
    signal.throwIfAborted();
    await this.commitMilestones(id, undefined, { removeLocalId: pair.localId });
    if (!this.milestones.has(id)) await peer.logout(pair.token).catch(() => undefined);
    return true;
  }

  private setDeletionWarning(id: string, localId: string, message?: string) {
    const key = JSON.stringify([id, localId]);
    if (message === this.deletionWarnings.get(key)) return;
    if (message) this.deletionWarnings.set(key, message);
    else this.deletionWarnings.delete(key);
    this.notify();
  }

  forgetMilestones(id: string, localId?: string) {
    this.interrupt(id);
    return this.serialize(id, async () => {
      const pairs = this.milestonesPairs(id);
      if (localId !== undefined) {
        const pair = this.milestonesPair(id, localId);
        if (pair) await this.saveMilestones(id, undefined, pair, false);
        return;
      }
      const changed = pairs.flatMap((pair) => {
        const task = this.milestonesTask(id, pair.localId);
        const clean = task && reflectLocal(task, pair, false);
        return clean && clean !== task
          ? [{ ...clean, updatedAt: Math.max(clean.updatedAt, this.now()) }]
          : [];
      });
      await this.persistMilestones(id, undefined, changed);
    });
  }

  private milestonesTask(id: string, localId: string) {
    const task = this.workspace.task(localId);
    return task && this.ownership(id)(task.projectId) ? task : undefined;
  }

  private async verifyMilestones(
    id: string,
    pair: MilestonesBinding,
    peer: Peer,
    signal: AbortSignal
  ) {
    const identity = await this.identify(id, signal);
    if (!sameAccount(pair, identity.taskies, identity.owner, pair.server)) throw different();
    const capability = await peer.enabled();
    if (capability.app !== "milestones" || !capability.referenceWrites)
      throw new PeerError("This Milestones server does not allow task links.", 403);
    if ((await peer.subject(pair.token)) !== pair.userId) throw different();
    signal.throwIfAborted();
    if (!this.plain.has(id) || !this.eligible(id)) throw inactive();
    return capability;
  }

  private async finishMilestones(
    id: string,
    pair: MilestonesPair,
    peer: Peer,
    signal: AbortSignal
  ) {
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    let row = await this.prepareMilestonesPair(
      id,
      pair,
      peer,
      capability.pairedTaskCreates === true,
      signal
    );
    const desired = reciprocalChange(pair, row);
    if (desired.change) {
      const response = await peer.exchange(
        pair.token,
        pair.sequence,
        [desired.change],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError(
          "Milestones declined the link change. Refresh before trying again.",
          409
        );
      row = await this.readMilestonesPairTask(id, peer, pair);
    }
    await this.verifyMilestones(id, pair, peer, signal);
    const settled = reciprocalChange(pair, row);
    if (settled.change) throw new PeerError("The Milestones task link did not settle.");
    if (pair.pending === "remove" || !settled.detail || !row) {
      await this.saveMilestones(id, undefined, pair, false);
      if (!this.milestones.has(id)) await peer.logout(pair.token).catch(() => undefined);
      return;
    }
    const local = this.milestonesTask(id, pair.localId);
    const completedAt = settled.detail.completedAt;
    const agreed =
      local && completedAt !== undefined && (local.completedAt !== null) === (completedAt !== null)
        ? { agreed: local.completedAt !== null }
        : undefined;
    const next = {
      ...pair,
      sequence: row.seq,
      pending: undefined,
      completion: pair.completion ?? agreed,
      creation: undefined,
      outbound: undefined,
    };
    await this.saveSettledMilestones(id, next, pair, local);
    this.showMilestonesDetails(id, pair.localId, settled.detail);
    this.notify();
  }

  private async prepareMilestonesPair(
    id: string,
    pair: MilestonesPair,
    peer: Peer,
    createsTasks: boolean,
    signal: AbortSignal
  ) {
    if (pair.pending === "add" && pair.outbound)
      return this.finishMilestonesCreation(id, pair, peer, createsTasks, signal);
    const row = await this.readMilestonesPairTask(id, peer, pair);
    if (pair.pending === "add" && pair.creation) {
      await this.ensureCreatedTask(id, pair, reciprocalChange(pair, row).detail, signal);
      await this.verifyMilestones(id, pair, peer, signal);
    }
    if (pair.pending !== "remove" && !this.milestonesTask(id, pair.localId))
      throw new PeerError("This Taskies task is unavailable. Disconnect its link.");
    return row;
  }

  private async ensureCreatedTask(
    id: string,
    pair: MilestonesPair,
    remote: MilestonesDetails | undefined,
    signal: AbortSignal
  ) {
    if (!remote) throw new PeerError("This Milestones task is unavailable. Disconnect its link.");
    const token = this.sync.secret(id);
    if (!token || !pair.creation) throw inactive();
    const { title, projectId } = pair.creation;
    if (!this.ownership(id)(projectId))
      throw new PeerError("The selected Taskies project is unavailable.");
    const peer = new Peer(pair.taskies, signal);
    const sequence = await peer.createPairedTask(token, pair.localId, {
      title,
      projectId,
      server: pair.server,
      peerUserId: pair.userId,
      remoteId: pair.remoteId,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    if ((this.sync.taskSequence(id, pair.localId) ?? 0) < sequence)
      throw new PeerError("The task was created. Sync Taskies and retry to finish linking.");
    const task = this.milestonesTask(id, pair.localId);
    if (!task || task.projectId !== projectId || reflectLocal(task, pair, true) !== task)
      throw new PeerError("The Taskies task moved or changed. Disconnect its link.");
  }

  private async saveSettledMilestones(
    id: string,
    next: MilestonesPair,
    pair: MilestonesPair,
    local: Task | undefined
  ) {
    if (!pair.outbound) return this.saveMilestones(id, next, pair, true);
    if (
      !local ||
      local.createdAt !== pair.outbound.createdAt ||
      reflectLocal(local, pair, true) !== local
    )
      throw new PeerError("Sync Taskies and retry to finish linking.");
    await this.commitMilestones(id, next, { syncConfirmed: true });
  }

  private async finishMilestonesCreation(
    id: string,
    pair: MilestonesPair,
    peer: Peer,
    enabled: boolean,
    signal: AbortSignal
  ) {
    const task = this.milestonesTask(id, pair.localId);
    const token = this.sync.secret(id);
    const creation = pair.outbound;
    if (!task || !token || !creation) throw new PeerError("This Taskies task is unavailable.");
    if (!enabled) throw new PeerError("This Milestones server cannot create tasks from Taskies.");
    if (pair.admitted) this.requireMilestonesProject(id, task.projectId, creation.projectId);
    if (!this.sync.taskSequence(id, pair.localId))
      throw new PeerError("Sync the selected Taskies task before creating its Milestones link.");
    this.validateOutboundSource(task, pair);
    const account = new Peer(pair.taskies, signal);
    await account.requirePairedTaskLinks(token);
    await peer.createMilestonesTask(pair.token, pair.remoteId, {
      ...creation,
      taskiesServer: pair.taskies,
      taskiesOwner: pair.owner,
      taskiesId: pair.localId,
    });
    const row = await this.readMilestonesPairTask(id, peer, pair);
    const desired = reciprocalChange(pair, row);
    if (
      !desired.detail ||
      desired.change ||
      !z.object({ projectId: z.literal(creation.projectId) }).safeParse(row?.data).success
    )
      throw new PeerError("Milestones did not confirm the linked task in the selected project.");
    await this.verifyMilestones(id, pair, peer, signal);
    await this.finishTaskiesReference(id, pair, account, token, signal);
    return row;
  }

  private async finishTaskiesReference(
    id: string,
    pair: MilestonesPair,
    account: Peer,
    token: string,
    signal: AbortSignal
  ) {
    const task = this.milestonesTask(id, pair.localId);
    const base = this.sync.taskSequence(id, pair.localId);
    if (!task || !base)
      throw new PeerError("Sync the selected Taskies task before finishing the link.");
    this.validateOutboundSource(task, pair);
    const sequence = await account.addPairedTaskLink(token, {
      id: pair.localId,
      base,
      server: pair.server,
      remoteId: pair.remoteId,
      createdAt: task.createdAt,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    const saved = this.milestonesTask(id, pair.localId);
    if (
      !saved ||
      reflectLocal(saved, pair, true) !== saved ||
      (this.sync.taskSequence(id, pair.localId) ?? 0) < sequence
    )
      throw new PeerError("Sync Taskies and retry to finish linking.");
  }

  private async saveMilestones(
    id: string,
    next: MilestonesPair | undefined,
    existing?: MilestonesPair,
    active?: boolean
  ) {
    const task = existing && this.milestonesTask(id, existing.localId);
    if (active && !task) throw new PeerError("This Taskies task is unavailable.");
    const changed =
      existing && task && active !== undefined ? reflectLocal(task, existing, active) : task;
    await this.commitMilestones(id, next, {
      task:
        changed && changed !== task
          ? { ...changed, updatedAt: Math.max(changed.updatedAt, this.now()) }
          : undefined,
      removeLocalId: existing?.localId,
      syncConfirmed: active === true && existing?.pending === "add",
    });
  }

  private async commitMilestones(
    id: string,
    next: MilestonesPair | undefined,
    { task, removeLocalId, syncConfirmed }: MilestonesCommit = {}
  ) {
    const previous = this.milestones.get(id);
    const pairs = this.milestonesPairs(id).filter(
      (pair) => pair.localId !== (next?.localId ?? removeLocalId)
    );
    const updated = next
      ? this.milestonesPairs(id).some((pair) => pair.localId === next.localId)
        ? this.milestonesPairs(id).map((pair) =>
            pair.localId === next.localId ? next : { ...pair, token: next.token }
          )
        : [...pairs.map((pair) => ({ ...pair, token: next.token })), next]
      : pairs;
    const binding = next ?? previous?.binding;
    const previousProject = previous?.project;
    const project =
      previousProject && next?.admitted && syncConfirmed
        ? {
            ...previousProject,
            lastTaskSyncAt: Math.max(previousProject.lastTaskSyncAt ?? 0, this.now()),
          }
        : previousProject;
    const state =
      binding && (updated.length || project) ? { binding, pairs: updated, project } : undefined;
    await this.persistMilestones(id, state, task ? [task] : []);
  }

  private async persistMilestones(
    id: string,
    state: MilestonesLinkState | undefined,
    tasks: Task[]
  ) {
    const key = milestonesPairPrefix + id;
    const previous = this.milestonesPairs(id);
    const retained = new Set(state?.pairs.map((pair) => pair.localId));
    const secrets = state
      ? { put: [{ id: key, secret: storeMilestonesLink(state) }] }
      : { delete: [key] };
    await this.workspace.applyLinked(tasks, secrets);
    if (state) this.milestones.set(id, state);
    else this.milestones.delete(id);
    for (const { localId } of previous) {
      if (retained.has(localId)) continue;
      this.milestoneDetails.get(id)?.delete(localId);
      this.deletionWarnings.delete(JSON.stringify([id, localId]));
      this.timeWarnings.delete(JSON.stringify([id, localId]));
    }
    if (!retained.size) this.milestoneDetails.delete(id);
    this.notify();
  }

  syncMilestonesTitle(id: string, source?: TitleSource, scheduled = false, localId?: string) {
    return this.serialize(id, async (signal) => {
      const { pair, peer, task, row, detail, base } = await this.openMilestonesFieldPair(
        id,
        localId,
        scheduled,
        signal,
        "title"
      );
      const draft = chooseTitle(
        pair.title,
        { taskies: task.title, milestones: detail.title },
        { taskies: base, milestones: row.seq },
        source
      );
      if (!draft && pair.title?.agreed === task.title && !pair.title.pending) return;
      if (draft) {
        await this.commitMilestones(id, { ...pair, title: { ...pair.title, pending: draft } });
        signal.throwIfAborted();
        await this.applyTitle(id, pair, task.title, row, peer, draft, signal);
      }
      signal.throwIfAborted();
      const agreed = draft?.title ?? task.title;
      this.showMilestonesDetails(id, pair.localId, { ...detail, title: agreed });
      await this.commitMilestones(
        id,
        { ...pair, title: { agreed } },
        {
          syncConfirmed: !!draft || pair.title?.pending?.title === agreed,
        }
      );
    });
  }

  private async openMilestonesFieldPair(
    id: string,
    localId: string | undefined,
    scheduled: boolean,
    signal: AbortSignal,
    field: "title" | "notes" | "planning"
  ) {
    if (!scheduled) await waitForAccount(this.sync.idle(id), signal);
    await this.requirePlain(id, signal, scheduled);
    const pair = this.milestonesPair(id, localId);
    if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
    const peer = new Peer(pair.server, signal, undefined, "milestones");
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    const permitted = {
      title: capability.titleWrites,
      notes: capability.notesWrites,
      planning: capability.planningWrites,
    };
    if (!permitted[field])
      throw new PeerError(`This Milestones server does not allow ${field} sync.`, 403);
    return { pair, peer, ...(await this.readMilestonesFieldPair(id, pair, peer)) };
  }

  private async readMilestonesFieldPair(id: string, pair: MilestonesPair, peer: Peer) {
    const task = this.milestonesTask(id, pair.localId);
    const row = await this.readMilestonesPairTask(id, peer, pair);
    const detail = reciprocalChange(pair, row).detail;
    if (
      !task ||
      !row ||
      !detail ||
      !this.milestonesUrl(task) ||
      linkedToHabits(row.data) ||
      task.links?.some((link) => link.app === "habits")
    )
      throw new PeerError("Sync needs both task links and a task without a Habits link.");
    this.showMilestonesDetails(id, pair.localId, detail);
    this.notify();
    const base = this.sync.taskSequence(id, task.id);
    if (!base) throw new PeerError("Sync the Taskies account before editing the paired task.");
    return { task, row, detail, base };
  }

  private async openMilestonesLabels(id: string, localId: string, signal: AbortSignal) {
    await this.requirePlain(id, signal, false);
    const pair = this.milestonesPair(id, localId);
    const project = this.milestones.get(id)?.project;
    if (!pair?.admitted || pair.pending || !project || this.workspace.settings().homeAccount !== id)
      throw new PeerError(
        "Admit the task to both paired projects and use this Taskies home account for its labels."
      );
    const peer = new Peer(pair.server, signal, undefined, "milestones");
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    if (!capability.labelLinks)
      throw new PeerError("This Milestones server does not allow label links.", 403);
    const { task, row, base } = await this.readMilestonesFieldPair(id, pair, peer);
    const labels = this.workspace
      .snapshot()
      .labels.filter((label) => task.labels.includes(label.id));
    const remote = await peer.milestonesLabels(pair.token, project.remoteProjectId);
    return { pair, peer, task, row, base, project, labels, remote };
  }

  async milestonesLabelChoices(id: string, localId: string) {
    await this.sync.run(id);
    await this.sync.idle(id);
    return this.serialize(id, async (signal) => {
      const { pair, labels, remote, row } = await this.openMilestonesLabels(id, localId, signal);
      const assigned = z.object({ labels: z.array(z.string()) }).parse(row.data).labels;
      return {
        taskies: labels.map(({ id, name, links }) => ({
          id,
          name,
          linkedId: links?.find((link) => link.app === "milestones" && link.server === pair.server)
            ?.id,
        })),
        milestones: remote.map(({ id, name, links }) => ({
          id,
          name,
          linkedId: links.find((link) => link.server === pair.taskies)?.id,
          assigned: assigned.includes(id),
        })),
      };
    });
  }

  async editMilestonesLabel(
    id: string,
    localId: string,
    labelId: string,
    remoteId: string,
    action: "pair" | "add"
  ) {
    await this.sync.run(id);
    await this.sync.idle(id);
    await this.serialize(id, async (signal) => {
      const { pair, peer, task, row, base, project, labels, remote } =
        await this.openMilestonesLabels(id, localId, signal);
      const label = labels.find((label) => label.id === labelId);
      const selected = remote.find((label) => label.id === remoteId);
      const labelBase = this.sync.labelSequence(id, labelId);
      const token = this.sync.secret(id);
      if (!label || !selected || !labelBase || !token)
        throw new PeerError(
          "The selected label or its account is unavailable. Reload the label choices."
        );
      const localLink = label.links?.find(
        (link) => link.app === "milestones" && link.server === pair.server
      );
      const remoteLink = selected.links.find((link) => link.server === pair.taskies);
      requireMilestonesLabelLinks(localLink?.id, remoteLink?.id, labelId, remoteId, action);
      const own = new Peer(pair.taskies, signal);
      await own.ownPairedLabel(token, {
        id: labelId,
        base: labelBase,
        taskId: task.id,
        taskBase: base,
        server: pair.server,
        remoteTask: pair.remoteId,
        remoteLabel: remoteId,
        linked: true,
        ...(action === "add" && { verifyAssignment: true }),
      });
      try {
        await peer.writeMilestonesLabel(pair.token, {
          labelId: remoteId,
          base: selected.seq,
          taskId: pair.remoteId,
          taskBase: row.seq,
          taskiesServer: pair.taskies,
          taskiesTaskId: task.id,
          taskiesLabelId: labelId,
          linked: true,
          ...(action === "add" && { assignProjectId: project.remoteProjectId }),
        });
      } catch (error) {
        if (action === "add") throw error;
        throw new PeerError(
          "The label link may be incomplete. Reload the labels and pair the same two IDs again."
        );
      }
    });
  }

  private async applyTitle(
    id: string,
    pair: MilestonesPair,
    localTitle: string,
    row: SyncRecord,
    peer: Peer,
    draft: TitleDraft,
    signal: AbortSignal
  ) {
    if (this.milestonesTask(id, pair.localId)?.title !== localTitle)
      throw new PeerError("The Taskies title changed during sync. Try again.");
    if (draft.source === "taskies") {
      const response = await peer.exchange(
        pair.token,
        row.seq,
        [titlePush(pair, row, draft)],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError(
          "The Milestones title could not be saved. Check it and try again.",
          409
        );
      return;
    }
    const token = this.sync.secret(id);
    if (!token) throw inactive();
    const local = new Peer(pair.taskies, signal);
    const sequence = await local.mirrorTitle(token, {
      id: pair.localId,
      title: draft.title,
      base: draft.base,
      server: pair.server,
      remoteId: pair.remoteId,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    if ((this.sync.taskSequence(id, pair.localId) ?? 0) < sequence)
      throw new PeerError("The title was saved. Sync Taskies and retry to refresh it.");
  }

  syncMilestonesTime(id: string, localId: string, scheduled = false) {
    return this.serialize(id, async (signal) => {
      if (!scheduled) await waitForAccount(this.sync.run(id, true), signal);
      await this.requirePlain(id, signal, scheduled);
      const pair = this.milestonesPair(id, localId);
      if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
      if (scheduled && !pair.time) return;
      try {
        await this.importMilestonesTime(id, pair, signal);
        this.setTimeWarning(id, localId);
      } catch (error) {
        if (!signal.aborted) this.setTimeWarning(id, localId, error);
        throw error;
      }
    });
  }

  private setTimeWarning(id: string, localId: string, error?: unknown) {
    const key = JSON.stringify([id, localId]);
    if (error === undefined) {
      if (this.timeWarnings.delete(key)) this.notify();
      return;
    }
    this.timeWarnings.set(
      key,
      error instanceof Error ? error.message : "Could not sync time entries."
    );
    this.notify();
  }

  stopMilestonesTime(id: string, localId: string) {
    return this.serialize(id, async () => {
      const pair = this.milestonesPair(id, localId);
      if (!pair?.time) return;
      this.setTimeWarning(id, localId);
      await this.commitMilestones(id, { ...pair, time: undefined });
    });
  }

  private async importMilestonesTime(id: string, pair: MilestonesPair, signal: AbortSignal) {
    const peer = new Peer(pair.server, signal, undefined, "milestones");
    const feature = await this.verifyMilestones(id, pair, peer, signal);
    const token = this.sync.secret(id);
    if (!feature.timeWrites || !token)
      throw new PeerError("This Milestones server does not support Taskies time imports.");
    const { task, row } = await this.readMilestonesFieldPair(id, pair, peer);
    const source = await new Peer(pair.taskies, signal).ownPairedTime(token, {
      id: pair.localId,
      server: pair.server,
      remoteId: pair.remoteId,
    });
    if (source.sourceOwner !== pair.owner || source.taskCreatedAt !== task.createdAt)
      throw new PeerError("The original Taskies task or account has changed.");
    if (pair.time && source.generation < pair.time.generation)
      throw new PeerError("The Taskies server returned an older time snapshot.");
    if (source.generation === pair.time?.generation) return;
    signal.throwIfAborted();
    const sequence = await peer.importMilestonesTime(
      pair.token,
      {
        taskId: pair.remoteId,
        base: row.seq,
        taskiesServer: pair.taskies,
      },
      source
    );
    await this.verifyMilestones(id, pair, peer, signal);
    await this.commitMilestones(
      id,
      { ...pair, time: { generation: source.generation } },
      { syncConfirmed: sequence > row.seq }
    );
  }

  syncMilestonesNotes(id: string, source?: TitleSource, scheduled = false, localId?: string) {
    return this.serialize(id, async (signal) => {
      const { pair, peer, task, row, detail, base } = await this.openMilestonesFieldPair(
        id,
        localId,
        scheduled,
        signal,
        "notes"
      );
      const unsupported = notesUnsupported(task.notes, detail.notes);
      if (unsupported) throw new PeerError(unsupported);
      const state = pair.notes;
      const draft = chooseLinkedText(
        state?.pending,
        state?.agreed,
        { taskies: task.notes, milestones: detail.notes },
        { taskies: base, milestones: row.seq },
        "notes",
        source
      );
      if (!draft && state?.agreed === task.notes && !state.pending) return;
      if (draft) {
        if (this.sync.taskHasPendingChange(id, pair.localId))
          throw new PeerError("Sync the selected Taskies notes before editing the paired task.");
        await this.commitMilestones(id, { ...pair, notes: { ...state, pending: draft } });
        signal.throwIfAborted();
        await this.applyNotes(id, pair, task.notes, row, peer, draft, signal);
      }
      signal.throwIfAborted();
      const agreed = draft?.value ?? task.notes;
      this.showMilestonesDetails(id, pair.localId, { ...detail, notes: agreed });
      await this.commitMilestones(
        id,
        { ...pair, notes: { agreed } },
        {
          syncConfirmed: !!draft || state?.pending?.value === agreed,
        }
      );
    });
  }

  private async applyNotes(
    id: string,
    pair: MilestonesPair,
    before: string,
    row: SyncRecord,
    peer: Peer,
    draft: NotesDraft,
    signal: AbortSignal
  ) {
    if (
      this.milestonesTask(id, pair.localId)?.notes !== before ||
      this.sync.taskHasPendingChange(id, pair.localId)
    )
      throw new PeerError("Sync the selected Taskies notes before editing the paired task.");
    if (draft.source === "taskies") {
      const response = await peer.exchange(
        pair.token,
        row.seq,
        [notesPush(pair, row, draft)],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError(
          "Milestones declined the notes edit. Check the linked notes before trying again.",
          409
        );
      return;
    }
    const token = this.sync.secret(id);
    if (!token) throw inactive();
    const sequence = await new Peer(pair.taskies, signal).mirrorNotes(token, {
      id: pair.localId,
      base: draft.base,
      notes: draft.value,
      server: pair.server,
      remoteId: pair.remoteId,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    if (
      (this.sync.taskSequence(id, pair.localId) ?? 0) < sequence ||
      this.milestonesTask(id, pair.localId)?.notes !== draft.value
    )
      throw new PeerError("The notes edit was saved. Sync Taskies and retry to refresh it.");
  }

  syncMilestonesPlanning(
    id: string,
    field: PlanningField,
    source?: TitleSource,
    scheduled = false,
    localId?: string
  ) {
    return this.serialize(id, async (signal) => {
      const { pair, peer, task, row, detail, base } = await this.openMilestonesFieldPair(
        id,
        localId,
        scheduled,
        signal,
        "planning"
      );
      const input = planningInput(field, task, detail.planning);
      if (!input.values) throw new PeerError(input.unsupported);
      const state = pair.planning?.[field];
      const draft = choosePlanning(
        state,
        input.values,
        { taskies: base, milestones: row.seq },
        source
      );
      if (!draft && samePlanning(input.values.taskies, state?.agreed) && !state?.pending) return;
      if (draft) {
        await this.commitMilestones(id, {
          ...pair,
          planning: { ...pair.planning, [field]: { ...state, pending: draft } },
        });
        signal.throwIfAborted();
        await this.applyPlanning(id, pair, row, peer, detail, input.values.taskies, draft, signal);
      }
      signal.throwIfAborted();
      const agreed = draft?.value ?? input.values.taskies;
      if (detail.planning)
        this.showMilestonesDetails(id, pair.localId, {
          ...detail,
          planning: { ...detail.planning, ...planningProjectionPatch(agreed) },
        });
      await this.commitMilestones(
        id,
        { ...pair, planning: { ...pair.planning, [field]: { agreed } } },
        { syncConfirmed: !!draft || samePlanning(agreed, state?.pending?.value) }
      );
    });
  }

  private async applyPlanning(
    id: string,
    pair: MilestonesPair,
    row: SyncRecord,
    peer: Peer,
    detail: MilestonesDetails,
    original: PlanningDraft["value"],
    draft: PlanningDraft,
    signal: AbortSignal
  ) {
    const task = this.milestonesTask(id, pair.localId);
    const input = task && planningInput(original.field, task, detail.planning);
    if (!input?.values || !samePlanning(input.values.taskies, original))
      throw new PeerError("The Taskies planning fields changed during sync. Try again.");
    if (draft.source === "taskies") {
      const response = await peer.exchange(
        pair.token,
        row.seq,
        [planningPush(pair, row, draft)],
        pair.remoteId
      );
      if (response.accepted.length !== 1)
        throw new PeerError(
          "Milestones declined the planning edit. Refresh before trying again.",
          409
        );
      return;
    }
    const token = this.sync.secret(id);
    if (!token) throw inactive();
    const sequence = await new Peer(pair.taskies, signal).mirrorPlanning(token, {
      id: pair.localId,
      base: draft.base,
      server: pair.server,
      remoteId: pair.remoteId,
      planning: draft.value,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    const updated = this.milestonesTask(id, pair.localId);
    const saved = updated && planningInput(original.field, updated, detail.planning);
    if (
      !saved?.values ||
      !samePlanning(saved.values.taskies, draft.value) ||
      (this.sync.taskSequence(id, pair.localId) ?? 0) < sequence
    )
      throw new PeerError("The planning edit was saved. Sync Taskies and retry to refresh it.");
  }

  syncMilestonesCompletion(
    id: string,
    source?: CompletionSource,
    localId?: string,
    scheduled = false
  ) {
    return this.serialize(id, async (signal) => {
      const selected = await this.openMilestonesCompletion(id, localId, scheduled, signal);
      if (!selected) return;
      const { pair, peer, task, row, completedAt } = selected;
      const decision = decideCompletion(
        pair.completion,
        task.completedAt,
        completedAt !== null,
        row.seq,
        source
      );
      if (decision.kind === "remote") {
        if (scheduled && this.sync.taskHasPendingChange(id, pair.localId))
          throw new PeerError("Sync the selected Taskies task first.");
        await this.sendMilestonesCompletion(id, pair, peer, row, decision.pending, signal);
        return;
      }
      if (decision.kind === "local") {
        await this.receiveMilestonesCompletion(id, pair, row, decision.done, source, signal);
        return;
      }
      if (
        !pair.completion?.incoming &&
        !pair.completion?.pending &&
        pair.completion?.agreed === decision.done
      )
        return;
      signal.throwIfAborted();
      await this.commitMilestones(
        id,
        { ...pair, sequence: row.seq, completion: { agreed: decision.done } },
        { syncConfirmed: confirmsMilestonesCompletion(pair, decision.done) }
      );
    });
  }

  private async openMilestonesCompletion(
    id: string,
    localId: string | undefined,
    scheduled: boolean,
    signal: AbortSignal
  ) {
    if (!scheduled) await waitForAccount(this.sync.idle(id), signal);
    await this.requirePlain(id, signal, scheduled);
    const pair = this.milestonesPair(id, localId);
    if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
    if (scheduled && pair.completion?.agreed === undefined) return;
    const peer = new Peer(pair.server, signal, undefined, "milestones");
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    if (scheduled && !capability.leafCompletionWrites) return;
    if (!capability.completionWrites)
      throw new PeerError("This Milestones server does not allow completion sync.", 403);
    const { task, row, detail } = await this.readMilestonesFieldPair(id, pair, peer);
    this.requireCompletionLeaf(task);
    if (detail.completedAt === undefined)
      throw new PeerError("Completion sync needs a current Milestones status.");
    return { pair, peer, task, row, completedAt: detail.completedAt };
  }

  private async receiveMilestonesCompletion(
    id: string,
    pair: MilestonesPair,
    row: SyncRecord,
    done: boolean,
    source: CompletionSource | undefined,
    signal: AbortSignal
  ) {
    const base = this.sync.taskSequence(id, pair.localId);
    const token = this.sync.secret(id);
    if (!base || !token || this.sync.taskHasPendingChange(id, pair.localId))
      throw new PeerError("Sync the selected Taskies task first.");
    const pending = pair.completion?.incoming;
    if (
      !source &&
      pending &&
      (pending.base !== base || pending.remoteSequence !== row.seq || pending.done !== done)
    )
      throw new PeerError("Completion changed during sync. Choose which app’s status to keep.");
    const draft: MilestonesPair = {
      ...pair,
      completion: {
        agreed: pair.completion?.agreed,
        incoming: { base, remoteSequence: row.seq, done },
      },
    };
    await this.commitMilestones(id, draft);
    signal.throwIfAborted();
    if (this.sync.taskHasPendingChange(id, pair.localId))
      throw new PeerError(
        "The Taskies status changed during sync. Choose which app’s status to keep."
      );
    const account = new Peer(pair.taskies, signal);
    const sequence = await account.mirrorCompletion(token, {
      id: pair.localId,
      base,
      done,
      server: pair.server,
      remoteId: pair.remoteId,
    });
    await waitForAccount(this.sync.run(id, true), signal);
    await waitForAccount(this.sync.idle(id), signal);
    const updated = this.completionTask(id, pair);
    if (
      (updated.completedAt !== null) !== done ||
      (this.sync.taskSequence(id, pair.localId) ?? 0) < sequence
    )
      throw new PeerError("The completion edit was saved. Sync Taskies and retry to refresh it.");
    const peer = new Peer(pair.server, signal, undefined, "milestones");
    await this.finishMilestonesCompletion(id, draft, peer, signal);
  }

  private async sendMilestonesCompletion(
    id: string,
    pair: MilestonesPair,
    peer: Peer,
    row: SyncRecord,
    pending: PendingCompletion,
    signal: AbortSignal
  ) {
    const draft = { ...pair, completion: { agreed: pair.completion?.agreed, pending } };
    await this.commitMilestones(id, draft);
    signal.throwIfAborted();
    if (this.completionTask(id, draft).completedAt !== pending.localAt)
      throw new PeerError(
        "The Taskies status changed during sync. Choose which app’s status to keep."
      );
    const response = await peer.exchange(
      pair.token,
      row.seq,
      [completionPush(draft, row, pending)],
      pair.remoteId
    );
    if (response.accepted.length !== 1)
      throw new PeerError("Milestones declined completion sync. Refresh before trying again.", 409);
    await this.finishMilestonesCompletion(id, draft, peer, signal);
  }

  private completionTask(id: string, pair: MilestonesPair) {
    const task = this.milestonesTask(id, pair.localId);
    if (
      !task?.links?.some(
        (link) =>
          link.app === "milestones" && link.server === pair.server && link.id === pair.remoteId
      )
    )
      throw new PeerError("Completion sync requires both reciprocal task links.");
    this.requireCompletionLeaf(task);
    return task;
  }

  private requireCompletionLeaf(task: Task) {
    if (
      !eligibleMilestonesCompletion(task) ||
      this.workspace.snapshot().tasks.some(({ parentId }) => parentId === task.id)
    )
      throw new PeerError("Completion sync is available for one-off tasks without subtasks.");
  }

  private async finishMilestonesCompletion(
    id: string,
    pair: MilestonesPair,
    peer: Peer,
    signal: AbortSignal
  ) {
    await this.verifyMilestones(id, pair, peer, signal);
    const row = await this.readMilestonesPairTask(id, peer, pair);
    const detail = reciprocalChange(pair, row).detail;
    const task = this.completionTask(id, pair);
    if (!row || detail?.completedAt === undefined || linkedToHabits(row.data))
      throw new PeerError("The linked Milestones task is unavailable for completion sync.");
    const decision = decideCompletion(
      pair.completion,
      task.completedAt,
      detail.completedAt !== null,
      row.seq
    );
    if (decision.kind !== "settled")
      throw new PeerError("Completion changed during sync. Choose which app’s status to keep.");
    signal.throwIfAborted();
    await this.commitMilestones(
      id,
      { ...pair, sequence: row.seq, completion: { agreed: decision.done } },
      { syncConfirmed: true }
    );
    this.showMilestonesDetails(id, pair.localId, detail);
    this.notify();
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
    if (localOnly) {
      await this.latest(id);
      if (this.milestones.has(id)) await this.forgetMilestones(id);
    }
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
    if (this.queue.has(id) || !this.eligible(id) || this.stopped || !this.plain.has(id)) return;
    const pairs = await this.serialize(id, async () => this.milestonesPairs(id)).catch(() => []);
    for (const pair of pairs) await this.scheduleMilestonesPair(id, pair);
    const link = this.data.get(id);
    if (link?.token && !link.paused) {
      await this.run(id, undefined, true).catch(() => this.local(id));
    }
  }

  private async scheduleMilestonesPair(id: string, pair: MilestonesPair) {
    if (pair.deletion) {
      const handled = await this.serialize(id, async (signal) => {
        const current = this.milestonesPair(id, pair.localId);
        return current ? this.reconcileMilestonesDeletion(id, current, signal) : true;
      }).catch(() => true);
      if (handled) return;
    }
    await this.serialize(id, (signal) =>
      this.pushMilestonesRecurrence(id, pair.localId, signal)
    ).catch(() => undefined);
    if (pair.title?.agreed !== undefined)
      await this.syncMilestonesTitle(id, undefined, true, pair.localId).catch(() => undefined);
    if (pair.time) await this.syncMilestonesTime(id, pair.localId, true).catch(() => undefined);
    if (pair.notes?.agreed !== undefined)
      await this.syncMilestonesNotes(id, undefined, true, pair.localId).catch(() => undefined);
    if (pair.completion?.agreed !== undefined)
      await this.syncMilestonesCompletion(id, undefined, pair.localId, true).catch(() => undefined);
    for (const field of ["schedule", "priority"] as const) {
      if (pair.planning?.[field]?.agreed !== undefined)
        await this.syncMilestonesPlanning(id, field, undefined, true, pair.localId).catch(
          () => undefined
        );
    }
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
