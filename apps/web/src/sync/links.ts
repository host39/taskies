import type { SyncRecord } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { newId } from "@web/ids";
import type { Secret } from "@web/store/types";
import type { Identity } from "@web/sync/account-identity";
import type { Sync } from "@web/sync/engine";
import { HabitsLinks, habitsPrefix } from "@web/sync/habits-links";
import { different, inactive, sameAccount, signOut } from "@web/sync/link-account";
import { LinkLock, waitForAccount } from "@web/sync/link-lock";
import { restore } from "@web/sync/link-state";
import { LinkIssue, linkStatus } from "@web/sync/link-status";
import { linkedFields, MilestonesBatch } from "@web/sync/milestones-batch";
import {
  type CompletionSource,
  completionPush,
  decideCompletion,
  eligibleMilestonesCompletion,
  type PendingCompletion,
} from "@web/sync/milestones-completion";
import { deletionDirection } from "@web/sync/milestones-deletion";
import { MilestonesFieldWrites } from "@web/sync/milestones-field-writes";
import { editLabel, labelChoices } from "@web/sync/milestones-labels";
import { supportsMilestonesNotes, unsupportedNotes } from "@web/sync/milestones-notes";
import {
  createdTaskId,
  linkedToHabits,
  type MilestonesBinding,
  type MilestonesDetails,
  type MilestonesLinkState,
  type MilestonesOperation,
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
  type PlanningField,
  planningInput,
  planningProjectionPatch,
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
import { chooseLinkedText, chooseTitle, type TitleSource } from "@web/sync/milestones-title";
import { projectAccounts } from "@web/sync/outbox";
import { Peer, type PeerApp, PeerError, peerBase } from "@web/sync/peer";
import { isJoined } from "@web/sync/shares";
import { readState } from "@web/sync/taskies";
import { localDateTime } from "@web/views/dates";
import type { CompletionTarget, Workspace } from "@web/workspace/workspace";
import { z } from "zod";

type MilestonesSelection = { admitToProject?: boolean } & (
  | { localId: string; remoteId: string }
  | { projectId: string; remoteId: string }
  | { localId: string; remoteProjectId: string }
);
type MilestonesCommit = {
  task?: Task;
  removeLocalId?: string;
  syncConfirmed?: boolean;
};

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

function expiredMilestones(error: unknown) {
  return error instanceof PeerError && error.status === 401 && error.app === "milestones";
}

function warningText(warnings: MilestonesPair["warnings"]) {
  if (warnings) return [...new Set(Object.values(warnings))].join(" ");
}

function milestoneProjectId(data: unknown) {
  const projection = z.object({ projectId: z.string() }).safeParse(data);
  return projection.data?.projectId;
}

export class Links {
  private readonly habits: HabitsLinks;
  private readonly fields: MilestonesFieldWrites;
  private readonly milestones = new Map<string, MilestonesLinkState>();
  /** Milestones sign-ins that link nothing yet. They stay in memory. */
  private readonly sessions = new Map<string, MilestonesBinding>();
  private readonly milestoneDetails = new Map<string, Map<string, MilestonesDetails>>();
  private readonly batches = new Map<AbortSignal, MilestonesBatch>();
  private readonly queue = new Map<string, Promise<unknown>>();
  private readonly controllers = new Map<string, AbortController>();
  private stopped = false;
  private readonly open = new Set<string>();
  private readonly access = new LinkLock((id) => this.cancel(id));
  private readonly blocked = new Set<string>();

  confirm(id: string, opened: boolean) {
    if (opened) {
      this.open.add(id);
      this.blocked.delete(id);
    } else {
      this.open.delete(id);
      this.milestoneDetails.delete(id);
      this.blocked.add(id);
      this.cancel(id);
      void this.leaveMilestones(id);
    }
  }

  /** Reject any saved link that does not match the account's stored identity. */
  hasVerifiedLink(id: string, identity: Identity, secrets: Secret[]): boolean {
    const habit = secrets.find((entry) => entry.id === habitsPrefix + id);
    const milestones = secrets.find((entry) => entry.id === milestonesPairPrefix + id);
    const connection = habit && restore(habit.secret);
    const pairing = milestones && restoreMilestonesLink(milestones.secret, peerBase)?.binding;
    if ((habit && !connection) || (milestones && !pairing)) throw different();

    const url = peerBase(identity.server);
    for (const binding of [connection, pairing]) {
      if (binding && (binding.taskies !== url || binding.owner !== identity.subject)) {
        throw different();
      }
    }
    return Boolean(connection || pairing);
  }

  private async latest(id: string) {
    const secrets = await this.workspace.deviceSecrets();
    const milestone = secrets.find((entry) => entry.id === milestonesPairPrefix + id);
    const state = milestone && restoreMilestonesLink(milestone.secret, peerBase);
    if (milestone && !state) throw new PeerError("Unable to read the saved Milestones links.");
    if (state) this.milestones.set(id, state);
    else this.milestones.delete(id);
    const stored = secrets.find((entry) => entry.id === habitsPrefix + id);
    const link = stored && restore(stored.secret);
    if (stored && !link) throw new PeerError("Unable to read the saved link.");
    this.habits.load(id, link);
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
    this.fields = new MilestonesFieldWrites(sync, (id, localId) =>
      this.milestonesTask(id, localId)
    );
    this.habits = new HabitsLinks(workspace, now, notify, {
      serialize: (id, job) => this.serialize(id, job),
      requireOpen: (id, signal, scheduled) => this.requireOpen(id, signal, scheduled),
      identify: (id, signal) => this.identify(id, signal),
      ownership: (id) => this.ownership(id),
      eligible: (id) => this.eligible(id),
      open: (id) => this.open.has(id),
      blocked: (id) => this.blocked.has(id),
    });
    for (const entry of secrets) {
      if (entry.id.startsWith(milestonesPairPrefix)) {
        const state = restoreMilestonesLink(entry.secret, peerBase);
        if (state) this.milestones.set(entry.id.slice(milestonesPairPrefix.length), state);
      } else if (entry.id.startsWith(habitsPrefix)) {
        const link = restore(entry.secret);
        if (link) this.habits.load(entry.id.slice(habitsPrefix.length), link);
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
    return this.habits.view(id, this.queue.has(id));
  }

  milestonesStatus(id: string) {
    const link = this.milestones.get(id);
    if (!link || this.blocked.has(id)) return;
    const failed = link.pairs.find((pair) => pair.warnings);
    return linkStatus(
      link.binding.token,
      this.queue.has(id),
      link.binding.token ? warningText(failed?.warnings) : "Sign in to Milestones again."
    );
  }

  private eligible(id: string) {
    const account = this.sync.account(id);
    return account?.kind === "taskies" && !!this.sync.secret(id);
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

  url(task: Task) {
    return this.habits.url(task);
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

  complete(taskId: string, now: number, all: boolean, matches?: CompletionTarget) {
    const task = this.workspace.task(taskId);
    if (!task?.links?.length) return;
    // A locked device has the task's reference but cannot load the private Habits binding.
    // Falling through to ordinary completion would skip the mark and advance the recurrence.
    if (task.links.some((ref) => ref.app === "habits")) {
      const id = projectAccounts(this.workspace.snapshot().projects).get(task.projectId);
      if (id && this.sync.account(id)?.kind === "taskies") {
        const status = this.sync.getState().status[id];
        if (status?.credentialsLocked) throw new Error(status.message);
      }
    }
    return this.habits.complete(task, now, all, matches) ?? this.completeOccurrence(task, now);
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
      await this.requireOpen(id, signal, false);
      this.requireMilestonesAccess(id);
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
    const expected = this.sync.taskSequence(id, task.id);
    const { seq } = await peer.occurrence(token, task.id);
    if (seq !== expected || seq !== this.sync.taskSequence(id, task.id))
      throw new PeerError("The recurring task changed. Sync the account and try again.");
    const edit = { id: newId(), base: seq, ...action };
    const secret = JSON.stringify({ owner, task: task.id, edit });
    await this.workspace.applyRemote({}, { secrets: { put: [{ id: key, secret }] } });
    return { key, edit };
  }

  private pendingOccurrence(secrets: Secret[], id: string, taskId: string) {
    const key = `link:occurrence:${id}:${encodeURIComponent(taskId)}`;
    const pending = secrets.find((secret) => secret.id === key);
    return { key, draft: pending && pendingOccurrence.parse(JSON.parse(pending.secret)) };
  }

  private async pushMilestonesRecurrence(id: string, localId: string, signal: AbortSignal) {
    const pair = this.milestonesPair(id, localId);
    const task = pair && this.milestonesTask(id, pair.localId);
    const token = this.sync.secret(id);
    if (!pair?.token || pair.pending || !task || !recurringLink(task) || !token) return;
    return this.transfer(
      id,
      signal,
      () => this.sendRecurrence(id, pair, signal, token),
      "recurrence",
      localId
    );
  }

  private async sendRecurrence(
    id: string,
    pair: MilestonesPair,
    signal: AbortSignal,
    token: string
  ) {
    const peer = this.milestonesPeer(pair, signal);
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    if (!capability.recurrenceWrites)
      throw new PeerError("This Milestones server does not allow recurrence sync.", 403);
    const { summary } = await new Peer(pair.taskies, signal).occurrence(token, pair.localId);
    if (!summary || summary.version <= (pair.recurrenceVersion ?? 0)) return;
    const row = await this.readMilestonesPairTask(id, peer, pair);
    if (!row || !reciprocalChange(pair, row).detail || linkedToHabits(row.data))
      throw new PeerError("Check both task links before syncing recurrence.");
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

  /** Milestones writes use the Taskies server to open the account. */
  milestonesUnavailable(id: string): string | undefined {
    const { access } = this.sync.encryption(id);
    if (access === "server") return;
    if (access === "only_my_devices")
      return "Milestones needs your Taskies server to be able to open this account.";
    return "Sync your Taskies account to check whether it can connect to Milestones.";
  }

  private requireMilestonesAccess(id: string) {
    const reason = this.milestonesUnavailable(id);
    if (reason) throw new PeerError(reason, 403);
  }

  /** The canonical address of an `app` server, once it says that it takes links from Taskies. */
  async reach(id: string, app: PeerApp, address: string): Promise<string> {
    if (app === "milestones") this.requireMilestonesAccess(id);
    const server = peerBase(address);
    await new Peer(server, new AbortController().signal, undefined, app).enabled();
    return server;
  }

  /**
   * Hands a session just signed in at `server` to the account's link. A session the link cannot
   * use is signed out again.
   */
  async connect(id: string, app: PeerApp, address: string, token: string) {
    const server = peerBase(address);
    let resumed = false;
    try {
      if (app === "milestones") this.requireMilestonesAccess(id);
      if (app === "habits") await this.habits.run(id, { server, token });
      else resumed = (await this.signInMilestones(id, server, token)) === true;
    } catch (error) {
      await signOut(server, token, app);
      throw error;
    }
    if (resumed) await this.scheduled(id);
  }

  private signInMilestones(id: string, server: string, token: string) {
    return this.serialize(id, async (signal) => {
      await this.requireOpen(id, signal, false);
      this.requireMilestonesAccess(id);
      const identity = await this.identify(id, signal);
      const current = this.milestones.get(id);
      const peer = new Peer(server, signal, undefined, "milestones");
      const binding = { ...identity, server, token, userId: await peer.subject(token) };
      if (
        current &&
        (!sameAccount(current.binding, identity.taskies, identity.owner, server) ||
          current.binding.userId !== binding.userId)
      )
        throw different();
      await this.verifyMilestones(id, binding, peer, signal);
      if (!current) {
        await this.leaveMilestones(id);
        this.sessions.set(id, binding);
        this.notify();
        return;
      }
      const pairs = current.pairs.map((pair) => ({ ...pair, token }));
      await this.persistMilestones(id, { ...current, binding, pairs }, []);
      if (!current.binding.token) return true;
      await signOut(server, current.binding.token, "milestones");
    });
  }

  /** The Milestones server this account is signed in to, and whether anything is linked there. */
  milestonesAccount(id: string) {
    const linked = this.milestones.get(id)?.binding;
    const binding = linked ?? this.sessions.get(id);
    return binding && { server: binding.server, linked: !!linked };
  }

  /** Ends a Milestones sign-in that links nothing. */
  async leaveMilestones(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    this.notify();
    await signOut(session.server, session.token, "milestones");
  }

  /** Save a failure under its own task and operation. A successful notes
   * transfer, for example, must not dismiss a pending title choice. */
  private async reportMilestones(
    id: string,
    localId: string | undefined,
    field: MilestonesOperation,
    message?: string
  ) {
    const pair = this.milestonesPair(id, localId);
    if (!pair || pair.warnings?.[field] === message) return;
    const warnings = { ...pair.warnings };
    if (message) warnings[field] = message;
    else delete warnings[field];
    await this.commitMilestones(id, {
      ...pair,
      warnings: Object.keys(warnings).length ? warnings : undefined,
    });
  }

  private async transfer<T>(
    id: string,
    signal: AbortSignal,
    job: (signal: AbortSignal) => Promise<T>,
    field?: MilestonesOperation,
    localId?: string
  ) {
    if (this.milestones.get(id)?.binding.token === "")
      throw new PeerError("Sign in to Milestones again.", 401);
    let result: T;
    try {
      result = await job(signal);
    } catch (error) {
      if (!signal.aborted && this.open.has(id) && !this.milestonesUnavailable(id))
        await this.transferFailed(id, error, field, localId);
      throw error;
    }
    if (field && !signal.aborted) await this.reportMilestones(id, localId, field);
    return result;
  }

  private async transferFailed(
    id: string,
    error: unknown,
    field?: MilestonesOperation,
    localId?: string
  ) {
    const current = this.milestones.get(id);
    if (!current?.binding.token) return;
    if (expiredMilestones(error)) {
      this.milestoneDetails.delete(id);
      const binding = { ...current.binding, token: "" };
      const pairs = current.pairs.map((pair) => ({ ...pair, token: "" }));
      await this.persistMilestones(id, { ...current, binding, pairs }, []);
    } else if (field) {
      const message =
        error instanceof LinkIssue ? error.message : "Could not sync with Milestones. Try again.";
      await this.reportMilestones(id, localId, field, message);
    }
  }

  private milestonesJob<T>(
    id: string,
    target:
      | { field: MilestonesOperation; localId?: string; scheduled?: false | MilestonesBatch }
      | undefined,
    job: (signal: AbortSignal) => Promise<T>
  ) {
    const scheduled = target?.scheduled;
    if (scheduled && this.batches.get(scheduled.active) !== scheduled) throw inactive();
    const run = (signal: AbortSignal) =>
      this.transfer(id, signal, job, target?.field, target?.localId);
    return scheduled ? run(scheduled.active) : this.serialize(id, run);
  }

  /** Runs `job` with the account's Milestones session, and forgets one that has ended. */
  private withMilestones<T>(
    id: string,
    job: (binding: MilestonesBinding, peer: Peer, signal: AbortSignal) => Promise<T>
  ) {
    return this.milestonesJob(id, undefined, async (signal) => {
      await this.requireOpen(id, signal, false);
      const binding = this.milestones.get(id)?.binding ?? this.sessions.get(id);
      if (!binding) throw new PeerError("Sign in to Milestones first.", 401);
      try {
        return await job(
          binding,
          new Peer(binding.server, signal, undefined, "milestones"),
          signal
        );
      } catch (error) {
        if (expiredMilestones(error) && this.sessions.delete(id)) this.notify();
        throw error;
      }
    });
  }

  previewMilestones(id: string): Promise<MilestonesPreview> {
    return this.withMilestones(id, async (binding, peer, signal) => {
      const verify = () => this.verifyMilestones(id, binding, peer, signal);
      const { pairedTaskCreates, projectPreviews } = await verify();
      const preview = await readMilestonesPreview(
        peer,
        binding.token,
        async () => {
          await verify();
        },
        signal
      );
      if (!pairedTaskCreates && !projectPreviews) preview.projectChoices = [];
      return {
        ...preview,
        ...(pairedTaskCreates && { createsTasks: true }),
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
    selection: { localProjectId: string; remoteProjectId: string }
  ) {
    return this.withMilestones(id, async (binding, peer, signal) => {
      const current = this.milestones.get(id);
      if (
        current?.project &&
        (current.project.localProjectId !== selection.localProjectId ||
          current.project.remoteProjectId !== selection.remoteProjectId)
      )
        throw new PeerError("Remove the current project pairing before choosing another.");
      if (!this.ownership(id)(selection.localProjectId))
        throw new PeerError("Choose a project from this Taskies account.");
      const preview = await this.readScopedMilestonesProject(
        id,
        binding,
        selection.remoteProjectId,
        peer,
        signal
      );
      const [remote] = preview.projectChoices;
      await this.persistMilestones(
        id,
        {
          binding,
          pairs: current?.pairs ?? [],
          project: {
            localProjectId: selection.localProjectId,
            remoteProjectId: remote.id,
            remoteTitle: remote.title,
            lastTaskSyncAt: current?.project?.lastTaskSyncAt,
          },
        },
        []
      );
      this.sessions.delete(id);
    });
  }

  previewMilestonesProject(id: string) {
    return this.milestonesJob(id, undefined, async (signal) => {
      await this.requireOpen(id, signal, false);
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
    return this.milestonesJob(id, undefined, async (signal) => {
      const pair = this.milestonesPair(id, localId);
      if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
      if (!admitted && !pair.admitted) return;
      if (admitted) {
        await this.requireOpen(id, signal, false);
        const peer = this.milestonesPeer(pair, signal);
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
      await this.reportMilestones(id, localId, "deletion");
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
      warning: warningText(pair.warnings),
      timeWarning: pair.warnings?.time,
      deletionWarning: pair.warnings?.deletion,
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

  pairMilestones(id: string, selected: MilestonesSelection) {
    return this.withMilestones(id, async (binding, peer, signal) => {
      if (
        "projectId" in selected
          ? !this.ownership(id)(selected.projectId)
          : !this.milestonesTask(id, selected.localId)
      )
        throw new PeerError("Choose a task or project from this Taskies account.");
      await this.verifyMilestones(id, binding, peer, signal);
      const draft = await this.startMilestonesPair(id, binding, selected, peer);
      this.requireUnpairedMilestonesTask(id, draft);
      signal.throwIfAborted();
      await this.saveMilestones(id, draft);
      this.sessions.delete(id);
      await this.finishMilestones(id, draft, peer, signal);
    });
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
    { taskies, owner, server, userId, token }: MilestonesBinding,
    selected: MilestonesSelection,
    peer: Peer
  ): Promise<MilestonesPair> {
    const binding = { taskies, owner, server, userId, token };
    if ("remoteProjectId" in selected) {
      const task = this.milestonesTask(id, selected.localId);
      if (!task) throw new PeerError("This Taskies task is unavailable.");
      this.validateMilestonesAdmission(id, selected, selected.remoteProjectId);
      const draft = await this.startMilestonesCreation(binding, task, selected.remoteProjectId);
      return { ...draft, admitted: selected.admitToProject ? true : undefined };
    }
    const { remoteId } = selected;
    const scope = selected.admitToProject ? this.milestones.get(id)?.project : undefined;
    this.validateMilestonesAdmission(id, selected, scope?.remoteProjectId);
    const row = await readPairedTask(peer, { token, remoteId }, scope?.remoteProjectId);
    if (!row?.data) throw new PeerError("This Milestones task is unavailable.");
    const localId =
      "localId" in selected
        ? selected.localId
        : await createdTaskId({ owner, server, userId }, remoteId);
    const pair: MilestonesPair = {
      ...binding,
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
    return this.milestonesJob(id, undefined, async (signal) => {
      await this.requireOpen(id, signal, false);
      const pair = this.milestonesPair(id, localId);
      if (!pair) return;
      if (this.milestoneDetails.get(id)?.delete(pair.localId)) this.notify();
      const peer = this.milestonesPeer(pair, signal);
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
    return this.milestonesJob(id, undefined, async (signal) => {
      await this.requireOpen(id, signal, false);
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
      await this.reportMilestones(id, localId, "deletion");
    });
  }

  disableMilestonesDeletion(id: string, localId: string) {
    return this.serialize(id, async () => {
      const pair = this.milestonesPair(id, localId);
      if (!pair) return;
      await this.commitMilestones(id, { ...pair, deletion: undefined });
      await this.reportMilestones(id, localId, "deletion");
    });
  }

  private async readDeletionStates(id: string, pair: MilestonesPair, signal: AbortSignal) {
    if (pair.admitted) throw new PeerError("Project pairing does not synchronize deletions.");
    const peer = this.milestonesPeer(pair, signal);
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
    const reviewed = pair.deletion;
    return this.transfer(
      id,
      signal,
      () => this.applyMilestonesDeletion(id, pair, reviewed, signal),
      "deletion",
      pair.localId
    );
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

  private milestonesPeer(pair: MilestonesBinding, signal: AbortSignal) {
    return this.batches.get(signal) ?? new Peer(pair.server, signal, undefined, "milestones");
  }

  private async verifyMilestones(
    id: string,
    pair: MilestonesBinding,
    peer: Peer,
    signal: AbortSignal
  ) {
    this.requireMilestonesAccess(id);
    if (peer instanceof MilestonesBatch) {
      const account = this.sync.account(id);
      if (!account || peerBase(account.url || location.origin) !== pair.taskies) throw different();
      const verified = peer.check(pair, this.sync.secret(id));
      if (verified) return verified;
    }
    const identity = await this.identify(id, signal);
    if (!sameAccount(pair, identity.taskies, identity.owner, pair.server)) throw different();
    this.requireMilestonesAccess(id);
    const capability = await peer.enabled();
    if (capability.app !== "milestones" || !capability.referenceWrites)
      throw new PeerError("This Milestones server does not allow task links.", 403);
    if ((await peer.subject(pair.token)) !== pair.userId) throw different();
    signal.throwIfAborted();
    if (!this.open.has(id) || !this.eligible(id)) throw inactive();
    this.requireMilestonesAccess(id);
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
    }
    if (!retained.size) this.milestoneDetails.delete(id);
    this.notify();
  }

  syncMilestonesTitle(
    id: string,
    source?: TitleSource,
    scheduled: false | MilestonesBatch = false,
    localId?: string
  ) {
    return this.milestonesJob(id, { field: "title", localId, scheduled }, async (signal) => {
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
        await this.fields.applyTitle(id, pair, task.title, row, peer, draft, signal);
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
    scheduled: false | MilestonesBatch,
    signal: AbortSignal,
    field: "title" | "notes" | "planning"
  ) {
    if (!scheduled) await waitForAccount(this.sync.idle(id), signal);
    await this.requireOpen(id, signal, !!scheduled);
    const pair = this.milestonesPair(id, localId);
    if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
    const peer = this.milestonesPeer(pair, signal);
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
    await this.requireOpen(id, signal, false);
    const pair = this.milestonesPair(id, localId);
    const project = this.milestones.get(id)?.project;
    if (!pair?.admitted || pair.pending || !project || this.workspace.settings().homeAccount !== id)
      throw new PeerError(
        "Admit the task to both paired projects and use this Taskies home account for its labels."
      );
    const peer = this.milestonesPeer(pair, signal);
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
    return this.milestonesJob(id, undefined, async (signal) => {
      return labelChoices(await this.openMilestonesLabels(id, localId, signal));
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
    await this.milestonesJob(id, undefined, async (signal) => {
      const labels = await this.openMilestonesLabels(id, localId, signal);
      await editLabel(labels, this.sync, id, signal, labelId, remoteId, action);
    });
  }

  syncMilestonesTime(id: string, localId: string, scheduled: false | MilestonesBatch = false) {
    return this.milestonesJob(id, { field: "time", localId, scheduled }, async (signal) => {
      if (!scheduled) await waitForAccount(this.sync.run(id, true), signal);
      await this.requireOpen(id, signal, !!scheduled);
      const pair = this.milestonesPair(id, localId);
      if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
      if (scheduled && !pair.time) return;
      await this.importMilestonesTime(id, pair, signal);
    });
  }

  stopMilestonesTime(id: string, localId: string) {
    return this.serialize(id, async () => {
      const pair = this.milestonesPair(id, localId);
      if (!pair?.time) return;
      await this.commitMilestones(id, { ...pair, time: undefined });
      await this.reportMilestones(id, localId, "time");
    });
  }

  private async importMilestonesTime(id: string, pair: MilestonesPair, signal: AbortSignal) {
    const peer = this.milestonesPeer(pair, signal);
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
    if (peer instanceof MilestonesBatch) peer.invalidate(pair.remoteId);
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

  syncMilestonesNotes(
    id: string,
    source?: TitleSource,
    scheduled: false | MilestonesBatch = false,
    localId?: string
  ) {
    return this.milestonesJob(id, { field: "notes", localId, scheduled }, async (signal) => {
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
        await this.fields.applyNotes(id, pair, task.notes, row, peer, draft, signal);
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

  syncMilestonesPlanning(
    id: string,
    field: PlanningField,
    source?: TitleSource,
    scheduled: false | MilestonesBatch = false,
    localId?: string
  ) {
    return this.milestonesJob(id, { field, localId, scheduled }, async (signal) => {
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
        await this.fields.applyPlanning(
          id,
          pair,
          row,
          peer,
          detail,
          input.values.taskies,
          draft,
          signal
        );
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

  syncMilestonesCompletion(
    id: string,
    source?: CompletionSource,
    localId?: string,
    scheduled: false | MilestonesBatch = false
  ) {
    return this.milestonesJob(id, { field: "completion", localId, scheduled }, async (signal) => {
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
    scheduled: false | MilestonesBatch,
    signal: AbortSignal
  ) {
    if (!scheduled) await waitForAccount(this.sync.idle(id), signal);
    await this.requireOpen(id, signal, !!scheduled);
    const pair = this.milestonesPair(id, localId);
    if (!pair || pair.pending) throw new PeerError("Finish linking both tasks first.");
    if (scheduled && pair.completion?.agreed === undefined) return;
    const peer = this.milestonesPeer(pair, signal);
    const capability = await this.verifyMilestones(id, pair, peer, signal);
    if (scheduled && !capability.leafCompletionWrites)
      throw new PeerError("This Milestones server does not allow automatic completion sync.", 403);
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
    const peer = this.milestonesPeer(pair, signal);
    if (peer instanceof MilestonesBatch) peer.invalidate(pair.remoteId);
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
    return this.habits.run(id, { habitId, projectId });
  }
  unlink(id: string, remove: string) {
    this.interrupt(id);
    return this.habits.run(id, { remove });
  }
  refresh(id: string) {
    return this.habits.run(id);
  }
  async pause(id: string, paused: boolean) {
    this.interrupt(id);
    await this.serialize(id, async () => {
      const link = this.habits.get(id);
      if (link) await this.habits.save(id, { ...link, paused });
    });
    if (!paused) await this.refresh(id);
  }
  async disconnect(id: string, localOnly: boolean) {
    if (localOnly) {
      await this.latest(id);
      if (this.milestones.has(id)) await this.forgetMilestones(id);
    }
    if (!this.habits.get(id) && !this.queue.has(id)) {
      await this.latest(id);
      if (!this.habits.get(id)) return;
    }
    this.interrupt(id);
    if (localOnly) await this.serialize(id, () => this.habits.save(id));
    else await this.habits.run(id, { disconnect: true });
  }
  interrupt(id: string) {
    this.cancel(id);
    if (!this.stopped) this.access.interrupt(id);
  }

  async local(id: string) {
    if (!this.habits.get(id) || this.queue.has(id) || this.stopped || this.blocked.has(id)) return;
    await this.habits.local(id);
  }

  async scheduled(id: string) {
    if (this.queue.has(id) || !this.eligible(id) || this.stopped || !this.open.has(id)) return;
    await this.serialize(id, (signal) => this.scheduleMilestones(id, signal)).catch(
      () => undefined
    );
    const link = this.habits.get(id);
    if (link?.token && !link.paused) {
      await this.habits.run(id, undefined, true).catch(() => this.local(id));
    }
  }

  private async scheduleMilestones(id: string, signal: AbortSignal) {
    const state = this.milestones.get(id);
    const credential = this.sync.secret(id);
    if (!state?.binding.token || !credential) return;
    const pairs = state.pairs.filter(
      (pair) =>
        !pair.pending &&
        (linkedFields(pair) ||
          pair.time ||
          pair.deletion ||
          this.milestonesTask(id, pair.localId)?.recurrence)
    );
    if (!pairs.length) return;
    const batch = new MilestonesBatch(state.binding, credential, signal);
    this.batches.set(signal, batch);
    try {
      await this.transfer(
        id,
        signal,
        async () => {
          await this.requireOpen(id, signal, true);
          batch.permission = await this.verifyMilestones(id, state.binding, batch, signal);
          const fields = pairs.filter(linkedFields);
          await batch.pull(fields.filter((pair) => !pair.admitted));
          await batch.pull(
            fields.filter((pair) => pair.admitted),
            state.project?.remoteProjectId
          );
        },
        "sync",
        pairs[0].localId
      );
      for (const pair of pairs) {
        if (!this.milestones.get(id)?.binding.token || this.stopped || !this.open.has(id)) return;
        batch.check(pair, this.sync.secret(id));
        await this.scheduleMilestonesPair(id, pair, batch);
      }
      const latest = this.milestones.get(id);
      if (!latest?.binding.token || this.stopped || !this.open.has(id)) return;
      batch.check(latest.binding, this.sync.secret(id));
      const updated = latest.pairs.map((pair) => batch.checkpoint(pair));
      if (updated.some((pair, index) => pair !== latest.pairs[index]))
        await this.persistMilestones(id, { ...latest, pairs: updated }, []);
    } finally {
      this.batches.delete(signal);
    }
  }

  private async scheduleMilestonesPair(id: string, pair: MilestonesPair, batch: MilestonesBatch) {
    if (
      pair.deletion &&
      (await this.reconcileMilestonesDeletion(id, pair, batch.active).catch(() => true))
    )
      return;
    for (const step of this.milestonesSteps(id, pair, batch)) {
      if (!this.milestones.get(id)?.binding.token || this.stopped || !this.open.has(id)) return;
      try {
        await step();
      } catch (error) {
        // The field's warning has been saved. Other fields can still sync unless the session ended.
        if (expiredMilestones(error)) return;
      }
    }
  }

  private milestonesSteps(id: string, pair: MilestonesPair, batch: MilestonesBatch) {
    const localId = pair.localId;
    const task = this.milestonesTask(id, localId);
    const steps: (() => Promise<void>)[] = [];
    if (task?.recurrence)
      steps.push(() => this.pushMilestonesRecurrence(id, localId, batch.active));
    if (pair.time) steps.push(() => this.syncMilestonesTime(id, localId, batch));
    if (!batch.needsFields(pair, task, this.sync.taskSequence(id, localId))) return steps;
    if (pair.title?.agreed !== undefined)
      steps.push(() => this.syncMilestonesTitle(id, undefined, batch, localId));
    if (pair.notes?.agreed !== undefined)
      steps.push(() => this.syncMilestonesNotes(id, undefined, batch, localId));
    for (const field of ["schedule", "priority"] as const) {
      if (pair.planning?.[field]?.agreed !== undefined)
        steps.push(() => this.syncMilestonesPlanning(id, field, undefined, batch, localId));
    }
    if (pair.completion?.agreed !== undefined)
      steps.push(() => this.syncMilestonesCompletion(id, undefined, localId, batch));
    return steps;
  }

  private async requireOpen(id: string, signal: AbortSignal, scheduled: boolean) {
    if (this.stopped || !this.eligible(id) || this.sync.getState().status[id]?.status === "locked")
      throw inactive();
    if (!scheduled) await waitForAccount(this.sync.run(id, true), signal);
    signal.throwIfAborted();
    if (
      !this.open.has(id) ||
      !this.eligible(id) ||
      this.sync.getState().status[id]?.status !== "synced"
    )
      throw inactive();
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

  /** The account's own projects: a list others share with it keeps no links of theirs. */
  private ownership(id: string) {
    const { projects } = this.workspace.snapshot();
    const accounts = projectAccounts(projects);
    const state = this.sync.account(id)?.state;
    const shares = readState(state).shares ?? {};
    return (project: string) => accounts.get(project) === id && !isJoined(shares[project]?.role);
  }
}
