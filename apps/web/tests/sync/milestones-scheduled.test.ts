import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type SyncRecord } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import {
  type MilestonesPair,
  milestonesPairPrefix,
  storeMilestonesLink,
} from "@web/sync/milestones-pairing";
import type { PeerPush } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const binding = { taskies, server: milestones, owner: "owner", userId: "planner", token: "peer" };
beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
});

async function fixture(count: number, allFields = true) {
  const store = new MemoryStore();
  const tasks: Task[] = [];
  const pairs: MilestonesPair[] = [];
  const rows: SyncRecord[] = [];
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        remote: {},
        done: changes.map(({ entry }) => entry.id),
        meta: tasks.map((task, index) => ({
          id: syncKey(account.id, "tasks", task.id),
          seq: index + 1,
        })),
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
    "local"
  );
  const project = await seed.workspace.addProject({ name: "Plan", account: id });
  for (let index = 1; index <= count; index++) {
    const title = `Task ${index}`;
    const remoteId = `01934567-89ab-7cde-8fab-${String(index).padStart(12, "0")}`;
    const task = await seed.workspace.addTask({ title, projectId: project.id, priority: 2 });
    tasks.push({ ...task, links: [{ app: "milestones", server: milestones, id: remoteId }] });
    pairs.push({
      ...binding,
      localId: task.id,
      remoteId,
      sequence: index,
      title: { agreed: title },
      ...(allFields
        ? {
            notes: { agreed: "" },
            completion: { agreed: false },
            planning: {
              schedule: { agreed: { field: "schedule", start: null, due: null } },
              priority: { agreed: { field: "priority", priority: 2 } },
            },
          }
        : {}),
    });
    rows.push({
      kind: "tasks",
      id: remoteId,
      seq: index,
      updatedAt: index,
      data: {
        id: remoteId,
        title,
        notes: "",
        completedAt: null,
        start: null,
        due: null,
        priority: 2,
        updatedAt: index,
        links: [{ app: "taskies", server: taskies, id: task.id }],
      },
    });
  }
  await seed.workspace.applyRemote(
    { tasks: { put: tasks } },
    {
      secrets: {
        put: [{ id: milestonesPairPrefix + id, secret: storeMilestonesLink({ binding, pairs }) }],
      },
    }
  );
  seed.sync.stop();
  const requests: string[] = [];
  const cursors: number[] = [];
  const writes: PeerPush[] = [];
  let userId = "planner";
  let failPage = false;
  function exchange({ body }: RequestInit) {
    const { cursor, push, taskId }: { cursor: number; push: PeerPush[]; taskId?: string } =
      JSON.parse(String(body));
    if (!taskId) cursors.push(cursor);
    if (failPage && cursor > 0) return new Response(null, { status: 503 });
    const [change] = push;
    const row = rows.find((row) => row.id === taskId);
    if (change && row) {
      expect(change.base).toBe(row.seq);
      expect(change.data).toMatchObject({ updatedAt: row.updatedAt });
      const data = change.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Missing task");
      row.seq = Math.max(...rows.map((entry) => entry.seq)) + 1;
      row.updatedAt++;
      row.data = { ...data, updatedAt: row.updatedAt };
      writes.push(change);
      return Response.json({
        cursor: row.seq,
        accepted: [{ kind: "tasks", id: taskId, seq: row.seq }],
        rejected: [],
        pull: [],
        more: false,
      });
    }
    const selected = rows
      .filter((entry) => (!taskId || entry.id === taskId) && entry.seq > cursor)
      .sort((a, b) => a.seq - b.seq);
    const pull = failPage ? selected.slice(0, 1) : selected;
    return Response.json({
      cursor: pull.at(-1)?.seq ?? cursor,
      accepted: [],
      rejected: [],
      pull,
      more: selected.length > pull.length,
    });
  }
  rstest.stubGlobal("fetch", (url: string, init: RequestInit) => {
    requests.push(url);
    if (url === taskies + apiRoutes.me)
      return Response.json({ data: { id: "owner", pending: false } });
    if (url === milestones + apiRoutes.me)
      return Response.json({ data: { id: userId, pending: false } });
    if (url === `${milestones}/api/v1/links/taskies`)
      return Response.json({
        app: "milestones",
        enabled: true,
        mode: "pull",
        referenceWrites: true,
        titleWrites: true,
        notesWrites: true,
        planningWrites: true,
        completionWrites: true,
        leafCompletionWrites: true,
      });
    if (url === milestones + apiRoutes.sync) return exchange(init);
    throw new Error("Unexpected request");
  });
  return {
    id,
    open,
    requests,
    cursors,
    writes,
    tasks,
    rows,
    loginAs: (name: string) => {
      userId = name;
    },
    failPage: (fail: boolean) => {
      failPage = fail;
    },
  };
}

test.each([
  [1, false],
  [50, true],
] as const)(
  "checks %i linked tasks in four requests, including after restart",
  async (count, allFields) => {
    const server = await fixture(count, allFields);
    for (const cursor of [0, count]) {
      const { sync } = await server.open();
      try {
        server.requests.length = 0;
        await sync.runAll(true);
        expect(server.requests).toHaveLength(4);
        expect(server.cursors.at(-1)).toBe(cursor);
        expect(sync.links.milestonesStatus(server.id)?.status).toBe("synced");
        expect(server.writes).toEqual([]);
      } finally {
        sync.stop();
      }
    }
  }
);

test("an interrupted page or different peer identity cannot consume the cursor or write", async () => {
  const server = await fixture(3);
  const { sync, workspace } = await server.open();
  try {
    await workspace.updateTask(server.tasks[0].id, { title: "Changed title" });
    server.failPage(true);
    await sync.runAll(true);
    expect(server.cursors).toEqual([0, 1]);
    expect(server.writes).toEqual([]);
    expect(sync.links.milestonesStatus(server.id)?.status).toBe("error");
    server.failPage(false);
    server.loginAs("somebody-else");
    await sync.runAll(true);
    expect(server.cursors).toEqual([0, 1]);
    expect(server.writes).toEqual([]);
    server.loginAs("planner");
    await sync.runAll(true);
    expect(server.cursors).toEqual([0, 1, 0]);
    expect(server.writes).toHaveLength(1);
    expect(server.rows[0].data).toMatchObject({ title: "Changed title" });
    expect(sync.links.milestonesStatus(server.id)?.status).toBe("synced");
  } finally {
    sync.stop();
  }
});

test("uses one account check and the exact server revision for each local edit", async () => {
  const server = await fixture(3);
  const { sync, workspace } = await server.open();
  try {
    await sync.runAll(true);
    server.requests.length = 0;
    await workspace.updateTask(server.tasks[1].id, {
      title: "New title",
      notes: "New notes",
      priority: 1,
    });
    await sync.runAll(true);
    expect(server.cursors).toEqual([0, 3]);
    expect(server.requests.filter((url) => url !== milestones + apiRoutes.sync)).toHaveLength(3);
    expect(server.writes.map((write) => write.base)).toEqual([2, 4, 5]);
    expect(server.rows[1].data).toMatchObject({
      title: "New title",
      notes: "New notes",
      priority: 1,
      updatedAt: 5,
    });
    expect(server.writes.every((edit) => edit.id === server.rows[1].id)).toBe(true);
    expect(sync.links.milestonesStatus(server.id)?.status).toBe("synced");
  } finally {
    sync.stop();
  }
});
