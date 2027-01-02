import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTaskTitle } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault, savedPair } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import { chooseTitle } from "@web/sync/milestones-title";
import type { PeerPush } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
});

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const remoteId = "01934567-89ab-7cde-8fab-123456789abc";

function fixture({ loseResponse = false } = {}) {
  const store = new MemoryStore();
  const local = { task: undefined as Task | undefined, seq: 1 };
  const remote = {
    id: remoteId,
    title: "Exercise",
    notes: "Milestones notes",
    links: [{ app: "taskies", server: taskies, id: "" }],
  };
  let remoteSeq = 10;
  let writes = 0;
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
  function ownChange(init: RequestInit) {
    const { pairedTitle: request }: { pairedTitle: PairedTaskTitle } = JSON.parse(
      String(init.body)
    );
    expect(request).toMatchObject({
      id: local.task?.id,
      base: local.seq,
      server: milestones,
      remoteId,
    });
    if (!local.task) throw new Error("Missing selected task");
    local.task = { ...local.task, title: request.title };
    local.seq++;
    return Response.json({
      cursor: local.seq,
      accepted: [{ kind: "tasks", id: request.id, seq: local.seq }],
      rejected: [],
      pull: [],
      more: false,
    });
  }
  function peerChange(init: RequestInit) {
    const { push, cursor }: { push: PeerPush[]; cursor: number } = JSON.parse(String(init.body));
    if (push.length === 0) {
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
    }
    const [change] = push;
    expect(change.base).toBe(remoteSeq);
    expect(change.titleFor).toEqual({ server: taskies, id: local.task?.id });
    const title = local.task?.title;
    if (!title) throw new Error("Missing selected title");
    expect(change.data).toEqual({ ...remote, title });
    remote.title = title;
    remoteSeq++;
    writes++;
    if (loseResponse) throw new Error("The accepted title response was lost");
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
          titleWrites: true,
        });
      case taskies + apiRoutes.syncStatus:
        return Response.json({ data: { seq: local.seq, counts: {} } });
      case taskies + apiRoutes.sync:
        return ownChange(init);
      case milestones + apiRoutes.sync:
        return peerChange(init);
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  }
  async function seed(agreed = false) {
    const { workspace, sync } = await open();
    const { id } = await sync.addAccount(
      { kind: "taskies", name: "Taskies", url: taskies, order: 0 },
      "local"
    );
    const project = await workspace.addProject({ name: "Health", account: id });
    const task = await workspace.addTask({
      title: "Exercise",
      projectId: project.id,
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
                title: agreed ? { agreed: "Exercise" } : undefined,
              }),
            },
          ],
        },
      }
    );
    sync.stop();
    return { id, task };
  }
  function editLocal(title: string) {
    if (!local.task) throw new Error("Missing selected task");
    local.task = { ...local.task, title };
    local.seq++;
  }
  function editRemote(title: string) {
    remote.title = title;
    remoteSeq++;
  }
  return { open, fetch, seed, editLocal, editRemote, remote, writes: () => writes };
}

test("recovers a mirrored title on restart and requires a choice after both apps edit it", async () => {
  const server = fixture({ loseResponse: true });
  const { id, task } = await server.seed(true);
  rstest.stubGlobal("fetch", server.fetch);
  server.editLocal("Cycle");
  const interrupted = await server.open();
  await expect(interrupted.sync.links.syncMilestonesTitle(id)).rejects.toThrow();
  interrupted.sync.stop();
  const resumed = await server.open();
  await resumed.sync.links.syncMilestonesTitle(id);
  expect(server.writes()).toBe(1);
  server.editLocal("Stationary Bike");
  server.editRemote("Swim");
  await expect(resumed.sync.links.syncMilestonesTitle(id)).rejects.toThrow("Choose which app");
  expect(resumed.sync.links.milestonesView(id)?.titleChoice).toBe(true);
  expect(server.writes()).toBe(1);
  await resumed.sync.links.syncMilestonesTitle(id, { source: "milestones" });
  expect(resumed.workspace.task(task.id)?.title).toBe("Swim");
  expect(resumed.workspace.task(task.id)?.notes).toBe("Taskies notes");
  expect(server.remote.notes).toBe("Milestones notes");
  resumed.sync.stop();
});

test("scheduled sync mirrors one-sided titles only after the person agrees to title sync", async () => {
  const server = fixture();
  const { id, task } = await server.seed();
  rstest.stubGlobal("fetch", server.fetch);
  const { sync, workspace } = await server.open();
  server.editLocal("Cycle");
  await sync.runAll(true);
  expect(server.remote.title).toBe("Exercise");
  expect(server.writes()).toBe(0);
  await sync.links.syncMilestonesTitle(id, { source: "taskies" });
  expect(server.remote.title).toBe("Cycle");
  server.editLocal("Stationary Bike");
  await sync.runAll(true);
  expect(server.remote.title).toBe("Stationary Bike");
  expect(server.writes()).toBe(2);
  server.editRemote("Swim");
  await sync.runAll(true);
  expect(workspace.task(task.id)?.title).toBe("Swim");
  server.editLocal("Walk");
  server.editRemote("Run");
  await sync.runAll(true);
  expect(sync.links.milestonesView(id)?.titleChoice).toBe(true);
  expect(server.writes()).toBe(2);
  expect(server.remote.title).toBe("Run");
  expect(workspace.task(task.id)?.title).toBe("Walk");
  expect(workspace.task(task.id)?.notes).toBe("Taskies notes");
  sync.stop();
});

test("a pending title write keeps its base and requires a new choice after a stale target", () => {
  const pending = { source: "taskies" as const, title: "Cycle", base: 6 };
  const state = { agreed: "Exercise", pending };
  const titles = { taskies: "Cycle", milestones: "Exercise" };
  expect(chooseTitle(state, titles, { taskies: 3, milestones: 6 })).toEqual(pending);
  expect(() => chooseTitle(state, titles, { taskies: 3, milestones: 7 })).toThrow(
    "changed during sync"
  );
  expect(chooseTitle(state, titles, { taskies: 3, milestones: 7 }, "milestones")).toEqual({
    source: "milestones",
    title: "Exercise",
    base: 3,
  });
});

test("an expired Milestones session stays signed out without losing a waiting title", async () => {
  const server = fixture();
  const { id } = await server.seed(true);
  let requests = 0;
  rstest.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (url.startsWith(milestones)) requests++;
    if (
      url === milestones + apiRoutes.me &&
      new Headers(init.headers).get("authorization") === "Bearer peer"
    )
      return new Response(null, { status: 401 });
    return server.fetch(url, init);
  });
  server.editLocal("Cycle");
  const { sync, workspace } = await server.open();
  await sync.runAll(true);
  const stopped = requests;
  await sync.runAll(true);
  expect(requests).toBe(stopped);
  expect(sync.links.milestonesStatus(id)).toMatchObject({
    status: "signedOut",
    message: "Sign in to Milestones again.",
  });
  expect(sync.getState().status[id].status).toBe("synced");
  const saved = (await workspace.deviceSecrets()).find(
    (entry) => entry.id === milestonesPairPrefix + id
  );
  expect(saved?.secret).not.toContain('"peer"');
  sync.stop();
  const restarted = await server.open();
  await restarted.sync.runAll(true);
  expect(restarted.sync.links.milestonesStatus(id)?.status).toBe("signedOut");
  expect(requests).toBe(stopped);
  expect(server.remote.title).toBe("Exercise");
  await restarted.sync.links.connect(id, "milestones", milestones, "new-session");
  expect(server.remote.title).toBe("Cycle");
  await restarted.sync.runAll(true);
  expect(restarted.sync.links.milestonesStatus(id)?.status).toBe("synced");
  expect(server.remote.title).toBe("Cycle");
  expect(server.writes()).toBe(1);
  restarted.sync.stop();
});

test("a refusal is visible until a successful retry and a choice stays visible until resolved", async () => {
  const server = fixture();
  const { id } = await server.seed(true);
  let denied = true;
  rstest.stubGlobal("fetch", (url: string, init: RequestInit) =>
    denied && url === milestones + apiRoutes.sync
      ? new Response("private response", { status: 403 })
      : server.fetch(url, init)
  );
  const { sync } = await server.open();
  await sync.runAll(true);
  const warning = sync.links.milestonesStatus(id);
  expect(warning?.status).toBe("error");
  expect(warning?.message).toContain("does not allow");
  sync.stop();
  const next = await server.open();
  expect(next.sync.links.milestonesStatus(id)).toEqual(warning);
  denied = false;
  await next.sync.runAll(true);
  expect(next.sync.links.milestonesStatus(id)?.status).toBe("synced");
  server.editLocal("Bike");
  server.editRemote("Walk");
  await next.sync.runAll(true);
  expect(next.sync.links.milestonesStatus(id)?.status).toBe("error");
  expect(next.sync.links.milestonesStatus(id)?.message).toContain("Choose which app");
  await next.sync.links.syncMilestonesTitle(id, { source: "taskies" });
  expect(server.remote.title).toBe("Bike");
  expect(next.sync.links.milestonesStatus(id)?.status).toBe("synced");
  next.sync.stop();
});

test("an expired Taskies session does not sign out the Milestones account", async () => {
  const server = fixture();
  const { id, task } = await server.seed(true);
  server.editRemote("Cycle");
  let denied = true;
  rstest.stubGlobal("fetch", (url: string, init: RequestInit) =>
    denied && url === taskies + apiRoutes.sync
      ? new Response(null, { status: 401 })
      : server.fetch(url, init)
  );
  const { sync, workspace } = await server.open();
  try {
    await sync.runAll(true);
    expect(sync.links.milestonesStatus(id)).toMatchObject({
      status: "error",
      message: "Sign in to Taskies again.",
    });
    denied = false;
    await sync.runAll(true);
    expect(sync.links.milestonesStatus(id)?.status).toBe("synced");
    expect(workspace.task(task.id)?.title).toBe("Cycle");
  } finally {
    sync.stop();
  }
});
