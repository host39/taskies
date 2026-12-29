import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTaskCompletion } from "@taskies/contracts";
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

function fixture() {
  const store = new MemoryStore();
  const local = { task: undefined as Task | undefined, seq: 1 };
  const remote = {
    id: remoteId,
    title: "Native plan",
    notes: "Milestones notes",
    completedAt: 8 as number | null,
    links: [{ app: "taskies", server: taskies, id: "" }],
  };
  let remoteSeq = 10;
  let loseIncoming = false;
  let rejectIncoming = false;
  const incoming: PairedTaskCompletion[] = [];
  const outgoing: PeerPush[] = [];
  const adapter: Adapter = {
    async run({ account, changes }) {
      const task = local.task;
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: task ? { tasks: { put: [task] } } : {},
        meta: task ? [{ id: syncKey(account.id, "tasks", task.id), seq: local.seq }] : [],
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, { taskies: adapter });
    return { workspace, sync };
  }
  async function seed() {
    const { workspace, sync } = await open();
    const { id } = await sync.addAccount(
      { kind: "taskies", name: "Taskies", url: taskies, order: 0 },
      "local"
    );
    const project = await workspace.addProject({ name: "Health", account: id });
    const task = await workspace.addTask({
      projectId: project.id,
      title: "Local work",
      notes: "Taskies notes",
    });
    local.task = { ...task, links: [{ app: "milestones", server: milestones, id: remoteId }] };
    remote.links[0].id = task.id;
    await workspace.applyRemote(
      { tasks: { put: [local.task] } },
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
    sync.stop();
    return { id, task };
  }

  function accountCompletion(init: RequestInit) {
    const { pairedCompletion: selected } = JSON.parse(String(init.body)) as {
      pairedCompletion: PairedTaskCompletion;
    };
    if (!local.task) throw new Error("Missing local route fixture");
    expect(selected).toMatchObject({
      id: local.task.id,
      base: local.seq,
      server: milestones,
      remoteId,
    });
    incoming.push(selected);
    if (rejectIncoming) return Response.json({}, { status: 422 });
    local.task = { ...local.task, completedAt: selected.done ? 300 : null };
    local.seq++;
    if (loseIncoming) throw new Error("Acknowledgement was lost");
    return Response.json({
      cursor: local.seq,
      accepted: [{ kind: "tasks", id: selected.id, seq: local.seq }],
      rejected: [],
      pull: [],
      more: false,
    });
  }

  function milestonesCompletion(init: RequestInit) {
    const { taskId, push, cursor } = JSON.parse(String(init.body)) as {
      taskId?: string;
      push: PeerPush[];
      cursor: number;
    };
    if (taskId || push.length) expect(taskId).toBe(remoteId);
    if (!push.length)
      return Response.json({
        cursor: remoteSeq,
        accepted: [],
        rejected: [],
        more: false,
        pull:
          cursor === remoteSeq
            ? []
            : [{ kind: "tasks", id: remoteId, seq: remoteSeq, updatedAt: 10, data: remote }],
      });
    const [change] = push;
    expect(change.base).toBe(remoteSeq);
    expect(change.completionFor).toEqual({ server: taskies, id: local.task?.id });
    expect(change.data).toEqual({ ...remote, completedAt: local.task?.completedAt });
    Object.assign(remote, change.data);
    remoteSeq++;
    outgoing.push(change);
    return Response.json({
      cursor: remoteSeq,
      accepted: [{ kind: "tasks", id: remoteId, seq: remoteSeq }],
      rejected: [],
      pull: [],
      more: false,
    });
  }

  function fetch(url: string, init: RequestInit) {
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
          completionWrites: true,
          leafCompletionWrites: true,
        });
      case taskies + apiRoutes.syncStatus:
        return Response.json({
          data: { seq: local.seq, counts: {} },
        });
      case taskies + apiRoutes.sync:
        return accountCompletion(init);
      case milestones + apiRoutes.sync:
        return milestonesCompletion(init);
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  }

  function editLocal(completedAt: number | null, notes?: string) {
    if (!local.task) throw new Error("Missing selected task");
    local.task = { ...local.task, completedAt, notes: notes ?? local.task.notes };
    local.seq++;
  }

  function editRemote(completedAt: number | null) {
    remote.completedAt = completedAt;
    remoteSeq++;
  }

  return {
    open,
    seed,
    fetch,
    editLocal,
    editRemote,
    incoming,
    outgoing,
    remote,
    loseIncoming: () => {
      loseIncoming = true;
    },
    rejectIncoming: () => {
      rejectIncoming = true;
    },
  };
}

test("scheduled completion starts after agreement and recovers a lost incoming acknowledgment", async () => {
  const service = fixture();
  const { id, task } = await service.seed();
  rstest.stubGlobal("fetch", service.fetch);
  const initial = await service.open();
  try {
    await initial.sync.runAll(true);
    expect(initial.workspace.task(task.id)?.completedAt).toBeNull();
    expect(service.incoming).toHaveLength(0);
    expect(service.outgoing).toHaveLength(0);
    await initial.sync.links.syncMilestonesCompletion(id, "taskies", task.id);
    expect(service.remote.completedAt).toBeNull();

    service.editLocal(60);
    await initial.sync.runAll(true);
    expect(service.remote.completedAt).toBe(60);
    expect(service.outgoing).toHaveLength(2);

    service.editRemote(null);
    service.loseIncoming();
    await initial.sync.runAll(true);
    expect(service.incoming).toHaveLength(1);
    expect(initial.workspace.task(task.id)?.completedAt).toBe(60);
  } finally {
    initial.sync.stop();
  }

  const resumed = await service.open();
  try {
    await resumed.sync.runAll(true);
    expect(resumed.workspace.task(task.id)).toMatchObject({
      completedAt: null,
      title: "Local work",
      notes: "Taskies notes",
    });
    expect(service.incoming).toHaveLength(1);
    expect(service.outgoing).toHaveLength(2);
    expect(service.remote).toMatchObject({ title: "Native plan", notes: "Milestones notes" });
  } finally {
    resumed.sync.stop();
  }
});

test("scheduled completion does not retry an incoming write at a newer Taskies revision", async () => {
  const service = fixture();
  const { id, task } = await service.seed();
  rstest.stubGlobal("fetch", service.fetch);
  const { sync, workspace } = await service.open();
  try {
    await sync.links.syncMilestonesCompletion(id, "taskies", task.id);
    await sync.runAll(true);
    service.editRemote(81);
    service.rejectIncoming();
    await sync.runAll(true);
    expect(service.incoming).toHaveLength(1);
    service.editLocal(null, "Newer local edit");
    await sync.runAll(true);
    expect(service.incoming).toHaveLength(1);
    expect(service.outgoing).toHaveLength(1);
    expect(workspace.task(task.id)).toMatchObject({ completedAt: null, notes: "Newer local edit" });
    expect(sync.links.milestonesView(id, task.id)?.completionChoice).toBe(true);
    expect(sync.links.milestonesStatus(id)?.message).toContain("Choose which app");
  } finally {
    sync.stop();
  }
});
