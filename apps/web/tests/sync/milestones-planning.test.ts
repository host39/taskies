import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTaskPlanning } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault, savedPair } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import { planningProjectionPatch } from "@web/sync/milestones-planning";
import type { PeerPush } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const remoteId = "01934567-89ab-7cde-8fab-123456789abc";
const day = (date: string) => ({ date, time: null });

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
});

async function fixture(loseResponse?: "milestones" | "taskies") {
  const store = new MemoryStore();
  let local: Task | undefined;
  let seq = 2;
  let remoteSeq = 10;
  let peerWrites = 0;
  let accountWrites = 0;
  const remote = {
    id: remoteId,
    title: "Cycle",
    notes: "Keep plan notes",
    start: day("2026-12-20"),
    due: day("2026-12-23"),
    priority: 2,
    links: [{ app: "taskies", server: taskies, id: "" }],
  };
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: local ? { tasks: { put: [local] } } : {},
        meta: local ? [{ id: syncKey(account.id, "tasks", local.id), seq }] : [],
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, { taskies: adapter });
    return { workspace, sync };
  }
  function accepted(id: string, version: number) {
    return Response.json({
      cursor: version,
      accepted: [{ kind: "tasks", id, seq: version }],
      rejected: [],
      pull: [],
      more: false,
    });
  }
  function accountChange(init: RequestInit) {
    const { pairedPlanning }: { pairedPlanning: PairedTaskPlanning } = JSON.parse(
      String(init.body)
    );
    if (!local) throw new Error("Missing Taskies task");
    expect(pairedPlanning).toMatchObject({ id: local.id, base: seq, server: milestones, remoteId });
    const fields = pairedPlanning.planning;
    if (fields.field === "priority") local = { ...local, priority: fields.priority };
    else
      local = {
        ...local,
        start: fields.start ? day(fields.start) : null,
        due: fields.due ? day(fields.due) : null,
      };
    seq++;
    accountWrites++;
    if (loseResponse === "taskies" && accountWrites === 1)
      throw new Error("Lost an accepted Taskies planning edit");
    return accepted(local.id, seq);
  }
  function peerChange(init: RequestInit) {
    const { push }: { push: PeerPush[] } = JSON.parse(String(init.body));
    const [change] = push;
    if (!change) {
      return Response.json({
        cursor: remoteSeq,
        accepted: [],
        rejected: [],
        more: false,
        pull: [{ kind: "tasks", id: remoteId, seq: remoteSeq, updatedAt: 100, data: remote }],
      });
    }
    const field = change.planningFor?.field;
    expect(change).toMatchObject({
      base: remoteSeq,
      id: remoteId,
      planningFor: { field, server: taskies, id: local?.id },
    });
    if (!local || !field) throw new Error("Missing planning edit");
    const patch =
      field === "priority"
        ? planningProjectionPatch({ field, priority: local.priority as 1 | 2 | 3 })
        : planningProjectionPatch({
            field,
            start: local.start?.date ?? null,
            due: local.due?.date ?? null,
          });
    expect(change.data).toEqual({ ...remote, ...patch });
    Object.assign(remote, patch);
    remoteSeq++;
    peerWrites++;
    if (loseResponse === "milestones" && peerWrites === 1)
      throw new Error("Lost an accepted planning edit");
    return accepted(remoteId, remoteSeq);
  }
  rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    switch (url) {
      case taskies + apiRoutes.me:
        return Response.json({ data: { id: "owner", pending: false } });
      case milestones + apiRoutes.me:
        return Response.json({ data: { id: "planner", pending: false } });
      case `${milestones}/api/v1/links/taskies`:
        return Response.json({
          app: "milestones",
          enabled: true,
          mode: "pull",
          referenceWrites: true,
          planningWrites: true,
        });
      case taskies + apiRoutes.syncStatus:
        return Response.json({ data: { seq, counts: {} } });
      case taskies + apiRoutes.sync:
        return accountChange(init);
      case milestones + apiRoutes.sync:
        return peerChange(init);
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });
  const seed = await open();
  const { id } = await seed.sync.addAccount(
    { kind: "taskies", name: "Tasks", url: taskies, order: 0 },
    "local"
  );
  const project = await seed.workspace.addProject({ name: "Fitness", account: id });
  const task = await seed.workspace.addTask({
    title: "Cycle",
    projectId: project.id,
    notes: "Keep Taskies notes",
  });
  local = {
    ...task,
    priority: remote.priority,
    start: remote.start,
    due: remote.due,
    links: [{ app: "milestones", server: milestones, id: remoteId }],
  };
  remote.links[0].id = task.id;
  await seed.workspace.applyRemote(
    { tasks: { put: [local] } },
    {
      secrets: {
        put: [
          {
            id: milestonesPairPrefix + id,
            secret: savedPair({
              taskies,
              server: milestones,
              owner: "owner",
              userId: "planner",
              localId: task.id,
              remoteId,
              token: "peer",
              sequence: remoteSeq,
            }),
          },
        ],
      },
    }
  );
  seed.sync.stop();
  return {
    id,
    remote,
    open,
    task: task.id,
    editLocal(patch: Partial<Task>) {
      if (!local) throw new Error("Missing Taskies task");
      local = { ...local, ...patch };
      seq++;
    },
    editRemote(patch: Partial<typeof remote>) {
      Object.assign(remote, patch);
      remoteSeq++;
    },
    writes: () => ({ peerWrites, accountWrites }),
  };
}

test("mirrors independent planning fields on the next sync and preserves unsupported values", async () => {
  const setup = await fixture();
  const { sync, workspace } = await setup.open();
  try {
    await sync.links.syncMilestonesPlanning(setup.id, "schedule");
    await sync.links.syncMilestonesPlanning(setup.id, "priority");
    setup.editLocal({ start: day("2026-12-21"), due: day("2026-12-26") });
    setup.editRemote({ priority: 1 });
    await sync.runAll(true);
    expect(setup.remote.start).toEqual(day("2026-12-21"));
    expect(setup.remote.due).toEqual(day("2026-12-26"));
    expect(workspace.task(setup.task)?.priority).toBe(1);
    expect(setup.writes()).toEqual({ peerWrites: 1, accountWrites: 1 });

    setup.editLocal({ priority: 3 });
    await sync.runAll(true);
    expect(setup.remote.priority).toBe(3);
    expect(setup.writes()).toEqual({ peerWrites: 2, accountWrites: 1 });

    setup.editLocal({ due: day("2026-12-27") });
    setup.editRemote({ due: day("2026-12-28") });
    await sync.runAll(true);
    expect(sync.links.milestonesView(setup.id)?.planning?.schedule.choice).toBe(true);
    expect(sync.links.milestonesStatus(setup.id)?.message).toContain("Choose which app");
    expect(setup.writes()).toEqual({ peerWrites: 2, accountWrites: 1 });
    await sync.links.syncMilestonesPlanning(setup.id, "schedule", { source: "milestones" });
    expect(sync.links.milestonesStatus(setup.id)?.status).toBe("synced");
    expect(workspace.task(setup.task)?.due).toEqual(day("2026-12-28"));

    const timed = { date: "2026-12-28", time: "09:00:00" };
    setup.editLocal({ due: timed, priority: 4 });
    setup.editRemote({ due: day("2026-12-30"), priority: 4 });
    await sync.runAll(true);
    expect(sync.links.milestonesView(setup.id)?.planning).toMatchObject({
      schedule: { unsupported: "Timed or recurring dates stay in Taskies." },
      priority: { unsupported: "No Priority stays in Taskies." },
    });
    expect(setup.writes()).toEqual({ peerWrites: 2, accountWrites: 2 });
    expect(workspace.task(setup.task)).toMatchObject({
      due: timed,
      priority: 4,
      notes: "Keep Taskies notes",
    });
    expect(setup.remote).toMatchObject({
      due: day("2026-12-30"),
      priority: 4,
      notes: "Keep plan notes",
    });
    setup.editLocal({ priority: 2 });
    await sync.runAll(true);
    expect(sync.links.milestonesView(setup.id)?.planning?.priority.unsupported).toBe(
      "Low priority stays in Milestones."
    );
    expect(setup.writes()).toEqual({ peerWrites: 2, accountWrites: 2 });
  } finally {
    sync.stop();
  }
});

test.each(["milestones", "taskies"] as const)(
  "recovers after %s accepts a planning edit without reissuing it",
  async (lost) => {
    const setup = await fixture(lost);
    const first = await setup.open();
    await first.sync.links.syncMilestonesPlanning(setup.id, "schedule");
    if (lost === "milestones") setup.editLocal({ due: day("2026-12-29") });
    else setup.editRemote({ due: day("2026-12-29") });
    await expect(first.sync.links.syncMilestonesPlanning(setup.id, "schedule")).rejects.toThrow();
    first.sync.stop();
    const resumed = await setup.open();
    try {
      await resumed.sync.links.syncMilestonesPlanning(setup.id, "schedule");
      expect(setup.remote.due).toEqual(day("2026-12-29"));
      expect(resumed.workspace.task(setup.task)?.due).toEqual(day("2026-12-29"));
      expect(setup.writes()).toEqual({
        peerWrites: lost === "milestones" ? 1 : 0,
        accountWrites: lost === "taskies" ? 1 : 0,
      });
    } finally {
      resumed.sync.stop();
    }
  }
);
