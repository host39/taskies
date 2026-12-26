import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTimeSnapshot } from "@taskies/contracts";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault, savedPair } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const remoteId = "01934567-89ab-7cde-8fab-123456789abc";
const sourceOwner = "8e97b571-a51b-46db-a6f5-24df3595b281";

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
});

test("opts in to a complete source snapshot and retries an authoritative removal once", async () => {
  const store = new MemoryStore();
  let selected = "";
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: {},
        meta: selected ? [{ id: syncKey(account.id, "tasks", selected), seq: 10 }] : [],
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, { taskies: adapter });
    return { workspace, sync };
  }
  const seed = await open();
  const { id } = await seed.sync.addAccount(
    { kind: "taskies", name: "Tasks", url: taskies, order: 0 },
    "account"
  );
  const project = await seed.workspace.addProject({ name: "Tracking", account: id });
  const task = await seed.workspace.addTask({ projectId: project.id, title: "Walk" });
  selected = task.id;
  const remoteTime: PairedTimeSnapshot = {
    sourceOwner,
    taskId: selected,
    taskCreatedAt: task.createdAt,
    generation: 10,
    entries: [
      {
        id: "session",
        startedAt: 400,
        endedAt: 900,
        pausedAt: null,
        pausedMs: 200,
        note: "Keep raw session details",
        createdAt: 400,
        updatedAt: 900,
      },
    ],
  };
  await seed.workspace.applyRemote(
    {
      tasks: {
        put: [{ ...task, links: [{ app: "milestones", server: milestones, id: remoteId }] }],
      },
    },
    {
      secrets: {
        put: [
          {
            id: milestonesPairPrefix + id,
            secret: savedPair({
              taskies,
              server: milestones,
              owner: sourceOwner,
              userId: "planner",
              localId: task.id,
              remoteId,
              token: "peer",
              sequence: 10,
            }),
          },
        ],
      },
    }
  );
  seed.sync.stop();

  let remoteSeq = 10;
  let authoritativeReads = 0;
  let writes = 0;
  let actual = 0;
  let accepted: PairedTimeSnapshot["entries"] | undefined;
  let generation = 0;
  let loseRemovalResponse = true;

  function source(init: RequestInit) {
    expect(JSON.parse(String(init.body))).toEqual({ id: selected, server: milestones, remoteId });
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer account");
    authoritativeReads++;
    return Response.json({ data: remoteTime });
  }
  function destination(init: RequestInit) {
    const body = JSON.parse(String(init.body));
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer peer");
    if (body.taskId)
      return Response.json({
        cursor: remoteSeq,
        accepted: [],
        rejected: [],
        more: false,
        pull: [
          {
            kind: "tasks",
            id: remoteId,
            seq: remoteSeq,
            updatedAt: 20,
            data: {
              id: remoteId,
              title: "Walk",
              notes: "",
              links: [{ app: "taskies", server: taskies, id: selected }],
            },
          },
        ],
      });
    expect(body).toEqual({
      pairedTime: {
        taskId: remoteId,
        base: remoteSeq,
        taskiesServer: taskies,
        taskiesId: selected,
        generation: remoteTime.generation,
        sourceOwner,
        taskCreatedAt: task.createdAt,
        entries: remoteTime.entries,
      },
    });
    writes++;
    if (generation !== remoteTime.generation) {
      remoteSeq++;
      generation = remoteTime.generation;
      accepted = remoteTime.entries;
      actual++;
    }
    if (generation === 12 && loseRemovalResponse) {
      loseRemovalResponse = false;
      throw new Error("The removal acknowledgment was lost");
    }
    return Response.json({
      cursor: remoteSeq,
      accepted: [{ kind: "tasks", id: remoteId, seq: remoteSeq }],
      rejected: [],
      more: false,
      pull: [],
    });
  }

  rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    switch (url) {
      case taskies + apiRoutes.me:
        return Response.json({ data: { id: sourceOwner, pending: false } });
      case milestones + apiRoutes.me:
        return Response.json({ data: { id: "planner", pending: false } });
      case `${milestones}/api/v1/links/taskies`:
        return Response.json({
          app: "milestones",
          enabled: true,
          mode: "pull",
          referenceWrites: true,
          timeWrites: true,
        });
      case taskies + apiRoutes.syncStatus:
        return Response.json({
          data: { seq: remoteTime.generation, counts: {} },
        });
      case taskies + apiRoutes.pairedTime:
        return source(init);
      case milestones + apiRoutes.sync:
        return destination(init);
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });

  const first = await open();
  try {
    await first.sync.runAll(true);
    expect(authoritativeReads).toBe(0);
    await first.sync.links.syncMilestonesTime(id, selected);
    expect(first.sync.links.milestonesView(id)?.timeEnabled).toBe(true);
    expect(accepted).toEqual(remoteTime.entries);
    expect(actual).toBe(1);
    await first.sync.runAll(true);
    expect(writes).toBe(1);
    remoteTime.generation = 12;
    remoteTime.entries = [];
    await first.sync.runAll(true);
    expect(accepted).toEqual([]);
    expect(first.sync.links.milestonesView(id)?.timeWarning).toBeTruthy();
  } finally {
    first.sync.stop();
  }
  const second = await open();
  try {
    await second.sync.runAll(true);
    expect(actual).toBe(2);
    expect(writes).toBe(3);
    await second.sync.links.stopMilestonesTime(id, selected);
    const reads = authoritativeReads;
    await second.sync.runAll(true);
    expect(authoritativeReads).toBe(reads);
    expect(second.sync.links.milestonesView(id)?.timeEnabled).toBe(false);
  } finally {
    second.sync.stop();
  }
});
