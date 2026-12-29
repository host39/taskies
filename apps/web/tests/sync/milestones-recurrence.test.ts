import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault, savedPair } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import type { Occurrence, OccurrenceEdit } from "@web/sync/milestones-recurrence";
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
const now = () => new Date(2026, 11, 20, 9).getTime();
const before = { date: "2026-12-20", time: null };
const after = { date: "2026-12-21", time: null };

test("recovers an accepted Exercise completion after restart and forwards its undo", async () => {
  const store = new MemoryStore();
  const occurrence: Occurrence = { seq: 1, summary: null };
  let task: Task | undefined;
  let remoteSeq = 10;
  const marked: OccurrenceEdit[] = [];
  const forwarded: PeerPush[] = [];
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: task ? { tasks: { put: [task] } } : {},
        meta: task ? [{ id: syncKey(account.id, "tasks", task.id), seq: occurrence.seq }] : [],
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store, now);
    const sync = await Sync.open(workspace, store, { taskies: adapter }, { now });
    return { workspace, sync };
  }
  const first = await open();
  const { id } = await first.sync.addAccount(
    { kind: "taskies", name: "Tasks", url: taskies, order: 0 },
    "token"
  );
  const project = await first.workspace.addProject({ name: "Physical Health", account: id });
  const local = await first.workspace.addTask({
    title: "Exercise",
    projectId: project.id,
    recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
    due: before,
  });
  task = { ...local, links: [{ app: "milestones", server: milestones, id: remoteId }] };
  await first.workspace.applyRemote(
    { tasks: { put: [task] } },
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
  first.sync.stop();
  const path = `${taskies}/api/v1/tasks/${task.id}/occurrence`;
  const remote = {
    id: remoteId,
    title: "Exercise",
    notes: "",
    links: [{ app: "taskies", server: taskies, id: task.id }],
  };
  let milestonesUnavailable = false;
  function serveOccurrence(init: RequestInit) {
    if (init.method === "GET") return Response.json(occurrence);
    const edit: OccurrenceEdit = JSON.parse(String(init.body));
    marked.push(edit);
    if (occurrence.summary?.id === edit.id) return Response.json(occurrence);
    expect(edit.base).toBe(occurrence.seq);
    const due = edit.undo ? before : after;
    if (task) task = { ...task, due };
    occurrence.seq++;
    occurrence.summary = {
      id: edit.id,
      version: occurrence.seq - 1,
      nextOccurrence: due,
      lastCompletedAt: edit.undo ? null : now(),
      total: edit.undo ? 0 : 1,
    };
    if (marked.length === 1) throw new Error("Lost the accepted response");
    return Response.json(occurrence);
  }
  function serveMilestones(init: RequestInit) {
    const request: { push: PeerPush[] } = JSON.parse(String(init.body));
    if (request.push.length === 0)
      return Response.json({
        cursor: remoteSeq,
        accepted: [],
        rejected: [],
        more: false,
        pull: [{ kind: "tasks", id: remoteId, seq: remoteSeq, updatedAt: now(), data: remote }],
      });
    const [change] = request.push;
    expect(change.base).toBe(remoteSeq);
    if (!milestonesUnavailable) {
      milestonesUnavailable = true;
      return new Response(null, { status: 503 });
    }
    forwarded.push(change);
    remoteSeq++;
    return Response.json({
      cursor: remoteSeq,
      accepted: [{ kind: "tasks", id: remoteId, seq: remoteSeq }],
      rejected: [],
      pull: [],
      more: false,
    });
  }
  rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === taskies + apiRoutes.me)
      return Response.json({ data: { id: "owner", pending: false } });
    if (url === milestones + apiRoutes.me)
      return Response.json({ data: { id: "planner", pending: false } });
    if (url === `${milestones}/api/v1/links/taskies`)
      return Response.json({
        app: "milestones",
        enabled: true,
        mode: "pull",
        referenceWrites: true,
        recurrenceWrites: true,
      });
    if (url === path) return serveOccurrence(init);
    if (url === milestones + apiRoutes.sync) return serveMilestones(init);
    throw new Error(`Unexpected request: ${url}`);
  });
  const interrupted = await open();
  await expect(interrupted.workspace.toggleTask(local.id)).rejects.toThrow();
  interrupted.sync.stop();
  const resumed = await open();
  await resumed.workspace.toggleTask(local.id);
  expect(marked[1]).toEqual(marked[0]);
  expect(resumed.workspace.task(local.id)?.due).toEqual(after);
  expect(forwarded).toHaveLength(0);
  expect(resumed.sync.links.milestonesStatus(id)?.status).toBe("error");
  await resumed.sync.runAll(true);
  expect(resumed.sync.links.milestonesStatus(id)?.status).toBe("synced");
  expect(forwarded[0].data).toMatchObject({
    recurrenceSummary: { version: 1, total: 1, nextOccurrence: after.date },
  });
  await resumed.workspace.undo();
  expect(marked[2].undo).toBe(marked[0].id);
  expect(resumed.workspace.task(local.id)?.due).toEqual(before);
  expect(forwarded[1].data).toMatchObject({
    recurrenceSummary: { version: 2, total: 0, nextOccurrence: before.date },
  });
  resumed.sync.stop();
});
