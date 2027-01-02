import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTaskNotes } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault, savedPair } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { supportsMilestonesNotes } from "@web/sync/milestones-notes";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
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
    notes: "Initial notes",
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
    const { pairedNotes: request }: { pairedNotes: PairedTaskNotes } = JSON.parse(
      String(init.body)
    );
    expect(request).toMatchObject({
      id: local.task?.id,
      base: local.seq,
      server: milestones,
      remoteId,
    });
    if (!local.task) throw new Error("Missing selected task");
    local.task = { ...local.task, notes: request.notes };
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
    const { push }: { push: PeerPush[] } = JSON.parse(String(init.body));
    if (push.length === 0) {
      return Response.json({
        cursor: remoteSeq,
        accepted: [],
        rejected: [],
        more: false,
        pull: [{ kind: "tasks", id: remoteId, seq: remoteSeq, updatedAt: 10, data: remote }],
      });
    }
    const [change] = push;
    expect(change.base).toBe(remoteSeq);
    expect(change.notesFor).toEqual({ server: taskies, id: local.task?.id });
    const notes = local.task?.notes;
    expect(change.data).toEqual({ ...remote, notes });
    if (notes === undefined) throw new Error("Missing selected notes");
    remote.notes = notes;
    remoteSeq++;
    writes++;
    if (loseResponse) throw new Error("The accepted notes response was lost");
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
          notesWrites: true,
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
      notes: "Initial notes",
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
                notes: agreed ? { agreed: "Initial notes" } : undefined,
              }),
            },
          ],
        },
      }
    );
    sync.stop();
    return { id, task };
  }
  function editLocal(notes: string) {
    if (!local.task) throw new Error("Missing selected task");
    local.task = { ...local.task, notes };
    local.seq++;
  }
  function editRemote(notes: string) {
    remote.notes = notes;
    remoteSeq++;
  }
  return { open, fetch, seed, editLocal, editRemote, remote, writes: () => writes };
}

test("notes round-trip raw Markdown and recover without another peer write", async () => {
  const server = fixture({ loseResponse: true });
  const { id, task } = await server.seed(true);
  rstest.stubGlobal("fetch", server.fetch);
  const localNotes = "  **To do**\r\n\r\n- café 🚲\n  ";
  server.editLocal(localNotes);
  const interrupted = await server.open();
  await expect(interrupted.sync.links.syncMilestonesNotes(id)).rejects.toThrow();
  interrupted.sync.stop();
  const resumed = await server.open();
  try {
    await resumed.sync.runAll(true);
    expect(server.writes()).toBe(1);
    expect(server.remote.notes).toBe(localNotes);
    const remoteNotes = "  **Done**\n\n- [Verify](https://plan.example.org)\n ";
    server.editRemote(remoteNotes);
    await resumed.sync.runAll(true);
    expect(resumed.workspace.task(task.id)?.notes).toBe(remoteNotes);
    expect(resumed.workspace.task(task.id)?.title).toBe("Exercise");
    expect(server.remote.title).toBe("Exercise");
    expect(server.writes()).toBe(1);
  } finally {
    resumed.sync.stop();
  }
});

test("notes keep both drafts after a divergence and preserve oversized text at source", async () => {
  const server = fixture();
  const { id, task } = await server.seed(true);
  rstest.stubGlobal("fetch", server.fetch);
  const { sync, workspace } = await server.open();
  try {
    server.editLocal("Local draft");
    server.editRemote("Remote draft");
    await sync.runAll(true);
    expect(sync.links.milestonesView(id)?.notes?.choice).toBe(true);
    expect(sync.links.milestonesStatus(id)?.message).toContain("Choose which app");
    expect(server.writes()).toBe(0);
    expect(workspace.task(task.id)?.notes).toBe("Local draft");
    expect(server.remote.notes).toBe("Remote draft");
    await sync.links.syncMilestonesNotes(id, { source: "milestones" });
    expect(workspace.task(task.id)?.notes).toBe("Remote draft");

    const large = "🚲".repeat(5_001);
    server.editLocal(large);
    await sync.runAll(true);
    expect(sync.links.milestonesView(id)?.notes?.unsupported).toMatch("stay in their app");
    await expect(sync.links.syncMilestonesNotes(id, { source: "milestones" })).rejects.toThrow(
      "stay in their app"
    );
    expect(workspace.task(task.id)?.notes).toBe(large);
    expect(server.writes()).toBe(0);
    expect(supportsMilestonesNotes("\ud800")).toBe(false);
    expect(supportsMilestonesNotes("\0")).toBe(false);
    expect(supportsMilestonesNotes("🚲".repeat(5_000))).toBe(true);
  } finally {
    sync.stop();
  }
});
