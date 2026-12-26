import type { Account, Task } from "@taskies/wasm";
import type { SyncState } from "@taskies/wasm/caldav";
import { newId } from "@web/ids";
import type { Change, Snapshot } from "@web/store/types";
import { type CaldavState, type Calendar, type Reservation, readState } from "@web/sync/caldav";
import { type Outgoing, remoteRow, SyncError } from "@web/sync/types";

function invalid(): never {
  throw new SyncError("Calendar task identities are inconsistent. Changes stay queued.", "error");
}

/** One account's workspace IDs. The planner and persisted DAV resources always use wire UIDs. */
export class CalendarIds {
  private readonly local = new Map<string, Map<string, string>>();
  private readonly wire = new Map<string, Reservation>();
  private readonly unresolved = new Map<string, string>();
  private readonly reserved = new Map<string, Reservation>();
  private readonly tasks: Map<string, Task>;
  private readonly pending = new Map<string, Outgoing["entry"]>();
  readonly state: CaldavState;
  readonly reservation?: CaldavState;
  readonly held = new Set<string>();

  constructor(account: Account, snapshot: Snapshot, changes: Outgoing[]) {
    const state = readState(account.state);
    this.state = state;
    const owned = new Set(
      snapshot.projects.filter((p) => p.account === account.id).map((p) => p.id)
    );
    this.tasks = new Map(
      snapshot.tasks.filter((t) => owned.has(t.projectId)).map((t) => [t.id, t])
    );
    for (const { entry } of changes)
      if (entry.kind === "tasks") this.pending.set(entry.record, entry);
    for (const uid of state.ambiguous ?? []) if (this.pending.has(uid)) this.held.add(uid);
    if (state.reserved !== undefined) {
      if (state.reserved?.version !== 1 || !Array.isArray(state.reserved.entries)) invalid();
      for (const row of state.reserved.entries) {
        if (!row || this.reserved.has(row.id)) invalid();
        this.reserved.set(row.id, row);
        this.bind(row);
      }
    }
    for (const calendar of state.calendars) this.restore(calendar);
    const cached = new Set<string>();
    for (const calendar of state.calendars) {
      for (const { taskId } of Object.values(calendar.state.items)) {
        if (
          cached.has(taskId) &&
          this.pending.has(taskId) &&
          !this.wire.has(taskId) &&
          !state.moves?.some((move) => move?.id === taskId)
        )
          this.held.add(taskId);
        cached.add(taskId);
      }
    }
    state.calendars = state.calendars.map((calendar) => this.legacy(calendar));
    // Reserve an unrelated wire UID before the first network call. A lost PUT
    // or a local delete followed by undo must reuse the same identity.
    let added = false;
    for (const [id] of this.pending) {
      if (this.wire.has(id) || this.held.has(id)) continue;
      if (cached.has(id)) {
        this.held.add(id);
        continue;
      }
      const task = this.tasks.get(id);
      if (!task) continue;
      const row = { id, uid: newId(), projectId: task.projectId };
      this.reserved.set(id, row);
      this.bind(row);
      added = true;
    }
    if (added)
      this.reservation = {
        ...readState(account.state),
        reserved: { version: 1, entries: [...this.reserved.values()] },
      };
  }

  private bind({ id, uid, projectId }: Reservation) {
    if (
      typeof id !== "string" ||
      !id ||
      typeof uid !== "string" ||
      !uid ||
      typeof projectId !== "string" ||
      !projectId
    )
      invalid();
    const map = this.local.get(projectId) ?? new Map<string, string>();
    const old = this.wire.get(id);
    if (
      (map.has(uid) && map.get(uid) !== id) ||
      (old && (old.uid !== uid || old.projectId !== projectId))
    )
      invalid();
    map.set(uid, id);
    this.local.set(projectId, map);
    this.wire.set(id, { id, uid, projectId });
  }

  private restore(calendar: Calendar) {
    const ids = calendar.identities;
    if (ids === undefined) return;
    if (ids?.version !== 1 || !Array.isArray(ids.bindings)) invalid();
    for (const binding of ids.bindings) {
      if (
        typeof binding?.href !== "string" ||
        !binding.href ||
        calendar.state.items[binding.href]?.taskId !== binding.uid ||
        this.wire.has(binding.id)
      )
        invalid();
      const { uid, id, unresolvedParent } = binding;
      this.bind({ uid, id, projectId: calendar.projectId });
      if (typeof unresolvedParent === "string" && !this.tasks.get(id)?.parentId)
        this.unresolved.set(id, unresolvedParent);
    }
  }

  private legacy(calendar: Calendar) {
    const retry = new Set(calendar.retry);
    const projectId = calendar.projectId;
    for (const [href, { taskId: uid }] of Object.entries(calendar.state.items)) {
      if (!uid || this.local.get(projectId)?.has(uid) || this.held.has(uid)) continue;
      if (this.state.moves?.some((move) => move?.to === projectId && move.id === uid)) continue;
      const task = this.tasks.get(uid);
      const entry = this.pending.get(uid);
      const move = this.state.moves?.find(
        (m) =>
          m?.id === uid &&
          (m.localId ?? uid) === uid &&
          m.from === projectId &&
          m.source === href &&
          m.etag === calendar.state.items[href].etag
      );
      const source = move?.from ?? entry?.sourceList ?? (entry?.was as Task | undefined)?.projectId;
      if (
        !calendar.identities &&
        !this.wire.has(uid) &&
        (source ?? task?.projectId) === projectId
      ) {
        this.bind({ uid, id: uid, projectId });
        if (task?.parentId && this.tasks.get(task.parentId)?.projectId !== projectId)
          this.unresolved.set(uid, task.parentId);
      } else retry.add(href);
    }
    return retry.size ? { ...calendar, retry: [...retry] } : calendar;
  }

  id(projectId: string, uid: string) {
    return this.local.get(projectId)?.get(uid);
  }
  uid(id: string) {
    return this.wire.get(id)?.uid ?? id;
  }
  owner(id: string) {
    return this.wire.get(id)?.projectId;
  }
  localState(projectId: string, state: SyncState): SyncState {
    const items = Object.fromEntries(
      Object.entries(state.items).map(([href, item]) => [
        href,
        { ...item, taskId: this.id(projectId, item.taskId) ?? "" },
      ])
    );
    return { ...state, items };
  }
  encode(task: Task): Task {
    const parent =
      task.parentId && this.tasks.get(task.parentId)?.projectId === task.projectId
        ? this.wire.get(task.parentId)?.uid
        : undefined;
    return {
      ...task,
      id: this.uid(task.id),
      parentId: parent ?? this.unresolved.get(task.id) ?? null,
    };
  }
  localTasks(projectId: string) {
    return [...this.tasks.values()]
      .filter((t) => t.projectId === projectId && this.owner(t.id) === projectId)
      .map((t) => this.encode(t));
  }
  accept(projectId: string, change: Change) {
    for (const task of change.tasks?.put ?? []) {
      if (
        this.held.has(task.id) ||
        this.id(projectId, task.id) ||
        this.state.moves?.some((m) => m?.to === projectId && m.id === task.id)
      )
        continue;
      this.bind({ projectId, uid: task.id, id: newId() });
    }
    if (change.tasks?.put)
      change.tasks.put = change.tasks.put.filter((task) => this.id(projectId, task.id));
    for (const task of change.tasks?.put ?? []) {
      const id = this.id(projectId, task.id);
      if (!id) continue;
      const parent = task.parentId;
      if (parent) this.unresolved.set(id, parent);
      else this.unresolved.delete(id);
      task.id = id;
      task.parentId = null;
    }
    if (change.tasks?.delete)
      change.tasks.delete = change.tasks.delete.flatMap((uid) => this.id(projectId, uid) ?? []);
  }
  moved(id: string, projectId: string) {
    const row = this.wire.get(id) ?? invalid();
    this.local.get(row.projectId)?.delete(row.uid);
    this.wire.delete(id);
    this.bind({ ...row, projectId });
  }

  finish(next: CaldavState, remote: Change) {
    const present = new Set<string>();
    for (const calendar of next.calendars) {
      for (const { taskId } of Object.values(calendar.state.items)) {
        const id = this.id(calendar.projectId, taskId);
        if (id) present.add(id);
      }
    }
    const incoming = new Map(remote.tasks?.put?.map((t) => [t.id, t]));
    for (const [id, uid] of this.unresolved) {
      const task = incoming.get(id) ?? this.tasks.get(id);
      if (!task || !present.has(id)) continue;
      const parent = this.id(task.projectId, uid);
      const parentId = parent && present.has(parent) ? parent : null;
      if (parentId) this.unresolved.delete(id);
      if (task.parentId !== parentId) remoteRow(remote, "tasks", id, { ...task, parentId });
    }
    next.calendars = next.calendars.map((calendar) => {
      const bindings = [];
      const bound = new Set<string>();
      for (const [href, { taskId: uid }] of Object.entries(calendar.state.items)) {
        const id = this.id(calendar.projectId, uid);
        if (!id) continue;
        // A rejected list keeps its previous cache, never duplicate bindings.
        if (bound.has(id)) return calendar;
        bound.add(id);
        const unresolvedParent = this.unresolved.get(id);
        bindings.push({ id, uid, href, ...(unresolvedParent ? { unresolvedParent } : {}) });
      }
      return { ...calendar, identities: { version: 1, bindings } };
    });
    for (const [id, row] of this.wire) {
      if (present.has(id)) this.reserved.delete(id);
      else if (this.pending.has(id)) this.reserved.set(id, row);
    }
    if (this.reserved.size) next.reserved = { version: 1, entries: [...this.reserved.values()] };
  }
}
