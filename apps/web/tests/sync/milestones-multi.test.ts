import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes } from "@taskies/contracts";
import type { Link } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault, savedPair } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix, restoreMilestonesLink } from "@web/sync/milestones-pairing";
import { type PeerPush, peerBase } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const firstId = "01934567-89ab-7cde-8fab-123456789abc";
const secondId = "01934567-89ab-7cde-8fab-fedcba987654";

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
  rstest.restoreAllMocks();
});

test("keeps a link, syncs another pair independently, and unlinks only that pair", async () => {
  const store = new MemoryStore();
  const taskIds: string[] = [];
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: {},
        meta: taskIds.map((id, index) => ({
          id: syncKey(account.id, "tasks", id),
          seq: index + 10,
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
    "account"
  );
  const project = await seed.workspace.addProject({ name: "Training", account: id });
  const first = await seed.workspace.addTask({ title: "Walk", projectId: project.id });
  const second = await seed.workspace.addTask({
    title: "Cycle",
    projectId: project.id,
    notes: "Keep",
  });
  taskIds.push(first.id, second.id);
  const localLink = { app: "milestones", server: milestones, id: firstId } satisfies Link;
  const original = savedPair({
    taskies,
    server: milestones,
    owner: "owner",
    userId: "planner",
    token: "original",
    localId: first.id,
    remoteId: firstId,
    sequence: 10,
    title: { agreed: "Walk" },
    completion: { agreed: false },
    recurrenceVersion: 3,
  });
  const key = milestonesPairPrefix + id;
  await seed.workspace.applyRemote(
    { tasks: { put: [{ ...first, links: [localLink] }] } },
    { secrets: { put: [{ id: key, secret: original }] } }
  );
  seed.sync.stop();

  const rows = new Map([
    [
      firstId,
      {
        id: firstId,
        title: "Walk",
        seq: 10,
        links: [{ app: "taskies", server: taskies, id: first.id }],
      },
    ],
    [secondId, { id: secondId, title: "Cycle", seq: 20, links: [] }],
  ]);
  let rejectFirst = false;
  let logouts = 0;
  let exchanges = 0;
  const writes: PeerPush[] = [];
  function exchange(init: RequestInit) {
    exchanges++;
    const { taskId, push, cursor }: { taskId?: string; push: PeerPush[]; cursor: number } =
      JSON.parse(String(init.body));
    if (!taskId) {
      expect(push).toEqual([]);
      const pull = Array.from(rows.values())
        .filter((row) => row.seq > cursor && !(rejectFirst && row.id === firstId))
        .map(({ id, seq, title, links }) => ({
          kind: "tasks",
          id,
          seq,
          updatedAt: 100,
          data: { id, title, notes: "", links },
        }));
      return Response.json({
        cursor: pull.at(-1)?.seq ?? cursor,
        accepted: [],
        rejected: [],
        pull,
        more: false,
      });
    }
    const row = rows.get(taskId);
    if (!row || (rejectFirst && taskId === firstId)) throw new Error("Unreachable selected task");
    const [change] = push;
    if (change) {
      expect(change.id).toBe(taskId);
      expect(change.base).toBe(row.seq);
      const data = change.data as { title: string; links: typeof row.links };
      row.title = data.title;
      row.links = data.links;
      row.seq++;
      writes.push(change);
    }
    return Response.json({
      cursor: row.seq,
      accepted: change ? [{ kind: "tasks", id: taskId, seq: row.seq }] : [],
      rejected: [],
      pull: change
        ? []
        : [
            {
              kind: "tasks",
              id: taskId,
              seq: row.seq,
              updatedAt: 100,
              data: { id: taskId, title: row.title, notes: "", links: row.links },
            },
          ],
      more: false,
    });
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
          titleWrites: true,
        });
      case milestones + apiRoutes.sync:
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer renewed");
        return exchange(init);
      case milestones + apiRoutes.logout:
        logouts++;
        return new Response(null, { status: 204 });
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });

  async function secret(workspace: Workspace) {
    return (await workspace.deviceSecrets()).find((secret) => secret.id === key)?.secret;
  }
  const firstOpen = await open();
  const observer = await open();
  try {
    expect(firstOpen.sync.links.milestonesViews(id).map((pair) => pair.localId)).toEqual([
      first.id,
    ]);
    expect(await secret(firstOpen.workspace)).toBe(original);
    await firstOpen.sync.run(id, true);
    expect(firstOpen.sync.encryption(id).access).toBe("server");
    // Signing in again replaces the session of every link and ends the old one.
    await firstOpen.sync.links.connect(id, "milestones", milestones, "renewed");
    expect(logouts).toBe(1);
    await firstOpen.sync.links.pairMilestones(id, {
      localId: second.id,
      remoteId: secondId,
    });
    await expect(
      firstOpen.sync.links.pairMilestones(id, {
        localId: first.id,
        remoteId: firstId,
      })
    ).rejects.toThrow("already has a Milestones connection");
    expect(writes).toHaveLength(1);
    expect(observer.sync.links.milestonesViews(id).map((pair) => pair.localId)).toEqual([first.id]);
    await observer.sync.runAll(true);
    expect(observer.sync.links.milestonesViews(id).map((pair) => pair.localId)).toEqual([
      first.id,
      second.id,
    ]);
    const saved = await secret(firstOpen.workspace);
    if (!saved) throw new Error("Missing connection");
    expect(JSON.parse(saved)).toMatchObject({ version: 1, binding: { token: "renewed" } });
    expect(saved.split('"token"')).toHaveLength(2);
    expect(restoreMilestonesLink(saved, peerBase)?.pairs).toEqual([
      expect.objectContaining({
        localId: first.id,
        remoteId: firstId,
        sequence: 10,
        title: { agreed: "Walk" },
        completion: { agreed: false },
        recurrenceVersion: 3,
      }),
      expect.objectContaining({ localId: second.id, remoteId: secondId, sequence: 21 }),
    ]);
  } finally {
    firstOpen.sync.stop();
    observer.sync.stop();
  }

  const resumed = await open();
  try {
    expect(resumed.sync.links.milestonesViews(id).map((pair) => pair.remoteId)).toEqual([
      firstId,
      secondId,
    ]);
    for (const [taskId, remote] of [
      [first.id, firstId],
      [second.id, secondId],
    ]) {
      const task = resumed.workspace.task(taskId);
      expect(task && resumed.sync.links.milestonesUrl(task)).toBe(
        `${milestones}/#/tasks/${remote}`
      );
    }
    await resumed.sync.links.syncMilestonesTitle(id, { localId: second.id });
    await resumed.workspace.updateTask(second.id, { title: "Cycle indoors" });
    rejectFirst = true;
    await resumed.sync.runAll(true);
    expect(rows.get(firstId)?.title).toBe("Walk");
    expect(rows.get(secondId)?.title).toBe("Cycle indoors");
    expect(resumed.sync.links.milestonesStatus(id)?.status).toBe("error");
    expect(writes[1]).toMatchObject({ id: secondId, titleFor: { server: taskies, id: second.id } });

    await resumed.sync.links.refreshMilestones(id, { remove: true, localId: second.id });
    expect(resumed.sync.links.milestonesViews(id).map((pair) => pair.localId)).toEqual([first.id]);
    expect(resumed.workspace.task(second.id)).toMatchObject({
      title: "Cycle indoors",
      notes: "Keep",
      links: [],
    });
    expect(rows.get(secondId)?.links).toEqual([]);
    expect(resumed.workspace.task(first.id)?.links).toEqual([localLink]);
    expect(rows.get(firstId)?.links).toEqual([{ app: "taskies", server: taskies, id: first.id }]);
    expect(logouts).toBe(1);
    const before = exchanges;
    await resumed.sync.links.forgetMilestones(id);
    expect(await secret(resumed.workspace)).toBeUndefined();
    expect(exchanges).toBe(before);
  } finally {
    resumed.sync.stop();
  }
});
