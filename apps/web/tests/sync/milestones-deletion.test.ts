import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTaskDelete } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault, savedPair } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import type { PeerPush } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const remoteId = "01934567-89ab-7cde-8fab-123456789abc";

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
});

async function fixture(lost?: "taskies" | "milestones") {
  const store = new MemoryStore();
  let local: Task | undefined;
  let localDeleted = false;
  let remoteDeleted = false;
  let remoteMissing = false;
  let localSeq = 2;
  let remoteSeq = 10;
  let localDeletes = 0;
  let remoteDeletes = 0;
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: local ? { tasks: localDeleted ? { delete: [local.id] } : { put: [local] } } : {},
        meta: local ? [{ id: syncKey(account.id, "tasks", local.id), seq: localSeq }] : [],
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, { taskies: adapter });
    return { workspace, sync };
  }
  function accepted(task: string, version: number) {
    return Response.json({
      cursor: version,
      accepted: [{ kind: "tasks", id: task, seq: version }],
      rejected: [],
      pull: [],
      more: false,
    });
  }
  function proof(task: string, version: number, data?: object | null) {
    return Response.json({
      cursor: data === undefined ? 0 : version,
      accepted: [],
      rejected: [],
      pull:
        data === undefined ? [] : [{ kind: "tasks", id: task, seq: version, data, updatedAt: 100 }],
      more: false,
    });
  }
  function accountChange(init: RequestInit) {
    if (!local) throw new Error("Missing selected Taskies task");
    const {
      pairedDeletionState,
      pairedDelete,
    }: {
      pairedDeletionState?: PairedTaskDelete["target"];
      pairedDelete?: PairedTaskDelete;
    } = JSON.parse(String(init.body));
    const exact = { id: local.id, server: milestones, remoteId };
    if (pairedDeletionState) {
      expect(pairedDeletionState).toEqual(exact);
      return proof(local.id, localSeq, localDeleted ? null : { id: local.id });
    }
    expect(pairedDelete).toEqual({ target: exact, base: localSeq });
    expect(localDeleted).toBe(false);
    localDeletes++;
    localDeleted = true;
    localSeq++;
    if (lost === "taskies") throw new Error("Taskies committed the deletion but lost its response");
    return accepted(local.id, localSeq);
  }
  function peerChange(init: RequestInit) {
    if (!local) throw new Error("Missing selected Taskies task");
    const { pairedDeletionState, taskId, push } = JSON.parse(String(init.body));
    if (pairedDeletionState) {
      expect(pairedDeletionState).toEqual({ taskId: remoteId, server: taskies, id: local.id });
      return proof(
        remoteId,
        remoteSeq,
        remoteMissing ? undefined : remoteDeleted ? null : { id: remoteId }
      );
    }
    expect(taskId).toBe(remoteId);
    const changes: PeerPush[] = push;
    expect(changes).toEqual([
      {
        kind: "tasks",
        id: remoteId,
        base: remoteSeq,
        data: null,
        updatedAt: 0,
        deletionFor: { server: taskies, id: local.id },
      },
    ]);
    expect(remoteDeleted).toBe(false);
    remoteDeletes++;
    remoteDeleted = true;
    remoteSeq++;
    if (lost === "milestones")
      throw new Error("Milestones committed the deletion but lost its response");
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
          deletionWrites: true,
        });
      case taskies + apiRoutes.syncStatus:
        return Response.json({ data: { seq: localSeq, counts: {} } });
      case taskies + apiRoutes.sync:
        return accountChange(init);
      case milestones + apiRoutes.sync:
        expect(new Headers(init.headers).get("X-Taskies-Link")).toBe("1");
        return peerChange(init);
      case milestones + apiRoutes.logout:
        return new Response(null, { status: 204 });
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
    notes: "Keep on conflict",
  });
  local = { ...task, links: [{ app: "milestones", server: milestones, id: remoteId }] };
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
    open,
    task: task.id,
    deleteLocal() {
      localDeleted = true;
      localSeq++;
    },
    deleteMilestones() {
      remoteDeleted = true;
      remoteSeq++;
    },
    editLocal() {
      localSeq++;
    },
    missMilestones() {
      remoteMissing = true;
    },
    writes: () => ({ localDeletes, remoteDeletes }),
  };
}

test.each(["milestones", "taskies"] as const)(
  "recovers a reviewed leaf deletion after the %s destination response is lost",
  async (lost) => {
    const setup = await fixture(lost);
    const first = await setup.open();
    await first.sync.links.reviewMilestonesDeletion(setup.id, setup.task);
    if (lost === "milestones") setup.deleteLocal();
    else setup.deleteMilestones();
    await first.sync.runAll(true);
    expect(first.sync.links.milestonesView(setup.id)?.deletionEnabled).toBe(true);
    first.sync.stop();

    const resumed = await setup.open();
    try {
      await resumed.sync.runAll(true);
      expect(resumed.workspace.task(setup.task)).toBeUndefined();
      expect(resumed.sync.links.milestonesViews(setup.id)).toEqual([]);
      expect(setup.writes()).toEqual({
        localDeletes: lost === "taskies" ? 1 : 0,
        remoteDeletes: lost === "milestones" ? 1 : 0,
      });
    } finally {
      resumed.sync.stop();
    }
  }
);

test.each(["changed", "missing"] as const)(
  "retains data when the reviewed pair becomes %s",
  async (condition) => {
    const setup = await fixture();
    const { sync, workspace } = await setup.open();
    try {
      await sync.links.reviewMilestonesDeletion(setup.id, setup.task);
      if (condition === "changed") {
        setup.editLocal();
        setup.deleteMilestones();
      } else {
        setup.missMilestones();
      }
      await sync.runAll(true);
      expect(sync.links.milestonesView(setup.id)?.deletionWarning).toContain(
        condition === "changed" ? "changed after review" : "needs proof"
      );
      expect(workspace.task(setup.task)?.notes).toBe("Keep on conflict");
      expect(setup.writes()).toEqual({ localDeletes: 0, remoteDeletes: 0 });
    } finally {
      sync.stop();
    }
  }
);
