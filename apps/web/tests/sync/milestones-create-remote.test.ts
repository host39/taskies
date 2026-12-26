import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTaskLink } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import type { MilestonesTaskCreate } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const owner = "7fd55387-74eb-4cbc-b070-518435babfc9";
const planner = "5dd911bc-59fa-450f-8b10-d472dd0316ec";
const projectId = "01934567-89ab-7cde-8fab-123456789abc";
const remoteId = "018bcfe5-6800-7486-acbb-2df5cba90ed0";
const now = () => 1_700_000_000_000;

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
  rstest.restoreAllMocks();
});

async function fixture(lost: "Milestones" | "Taskies" | "unrelated") {
  const store = new MemoryStore();
  let local: Task | undefined;
  let localSeq = 2;
  let remote:
    | { id: string; projectId: string; title: string; notes: string; links: Task["links"] }
    | undefined;
  let createAttempts = 0;
  let localWrites = 0;
  let accountAttempts = 0;
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: local ? { tasks: { put: [local] } } : {},
        meta: local ? [{ id: syncKey(account.id, "tasks", local.id), seq: localSeq }] : [],
      };
    },
  };
  async function open() {
    const ids = ["training", "exercise"];
    const workspace = await Workspace.open(store, now, () => {
      const id = ids.shift();
      if (id === undefined) throw new Error("Unexpected new local record");
      return id;
    });
    const sync = await Sync.open(workspace, store, { taskies: adapter }, { now });
    return { workspace, sync };
  }
  function accepted(id: string, seq: number) {
    return Response.json({
      cursor: seq,
      accepted: [{ kind: "tasks", id, seq }],
      rejected: [],
      pull: [],
      more: false,
    });
  }
  function create(body: MilestonesTaskCreate) {
    expect(body).toEqual({
      projectId,
      title: "Cycle",
      taskiesServer: taskies,
      taskiesOwner: owner,
      taskiesId: "exercise",
      createdAt: now(),
    });
    ++createAttempts;
    if (lost === "unrelated") return accepted("01934567-89ab-7cde-8fab-fedcba987654", 10);
    remote ??= {
      id: remoteId,
      projectId,
      title: body.title,
      notes: "",
      links: [{ app: "taskies", server: taskies, id: "exercise" }],
    };
    if (lost === "Milestones" && createAttempts === 1)
      throw new Error("Lost Milestones response after commit");
    return accepted(remoteId, 10);
  }
  function addReference(init: RequestInit) {
    const { pairedLink }: { pairedLink: PairedTaskLink } = JSON.parse(String(init.body));
    expect(pairedLink).toEqual({
      id: "exercise",
      base: localSeq,
      server: milestones,
      remoteId,
      createdAt: now(),
    });
    ++accountAttempts;
    if (!local) throw new Error("Missing selected Taskies task");
    if (!local.links?.length) {
      local = { ...local, links: [{ app: "milestones", server: milestones, id: remoteId }] };
      localSeq++;
      localWrites++;
    }
    if (lost === "Taskies" && accountAttempts === 1)
      throw new Error("Lost Taskies response after commit");
    return accepted(local.id, localSeq);
  }
  rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    switch (url) {
      case taskies + apiRoutes.me:
        return Response.json({ data: { id: owner, pending: false } });
      case milestones + apiRoutes.me:
        return Response.json({ data: { id: planner, pending: false } });
      case `${milestones}/api/v1/links/taskies`:
        return Response.json({
          app: "milestones",
          enabled: true,
          mode: "pull",
          referenceWrites: true,
          pairedTaskCreates: true,
        });
      case taskies + apiRoutes.syncStatus:
        return Response.json({ data: { seq: localSeq, counts: {} } });
      case taskies + apiRoutes.sync:
        return addReference(init);
      case milestones + apiRoutes.sync: {
        const { pairedCreate, push, taskId } = JSON.parse(String(init.body));
        expect(new Headers(init.headers).get("X-Taskies-Link")).toBe("1");
        if (pairedCreate) return create(pairedCreate);
        expect(push).toEqual([]);
        expect(taskId).toBe(remoteId);
        return Response.json({
          cursor: remote ? 10 : 0,
          accepted: [],
          rejected: [],
          more: false,
          pull: remote
            ? [{ kind: "tasks", id: remoteId, seq: 10, updatedAt: now(), data: remote }]
            : [],
        });
      }
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });
  const first = await open();
  const { id } = await first.sync.addAccount(
    { kind: "taskies", name: "Tasks", url: taskies, order: 0 },
    "local"
  );
  const project = await first.workspace.addProject({ name: "Training", account: id });
  local = await first.workspace.addTask({
    title: "Cycle",
    projectId: project.id,
    notes: "Keep private Taskies notes",
  });
  expect(local.id).toBe("exercise");
  await first.sync.links.connect(id, "milestones", milestones, "peer");
  return {
    ...first,
    open,
    id,
    select: () =>
      first.sync.links.pairMilestones(id, {
        localId: "exercise",
        remoteProjectId: projectId,
      }),
    counts: () => ({ createAttempts, localWrites, accountAttempts }),
    remote: () => remote,
  };
}

test.each(["Milestones", "Taskies"] as const)(
  "recovers a Milestones creation after losing the %s response",
  async (lost) => {
    const setup = await fixture(lost);
    await expect(setup.select()).rejects.toThrow();
    expect(setup.sync.links.milestonesView(setup.id)?.pending).toBe("add");
    setup.sync.stop();

    const { workspace, sync } = await setup.open();
    try {
      await sync.links.refreshMilestones(setup.id);
      expect(setup.counts()).toEqual({
        createAttempts: 2,
        localWrites: 1,
        accountAttempts: lost === "Taskies" ? 2 : 1,
      });
      expect(setup.remote()).toMatchObject({ id: remoteId, projectId, title: "Cycle", notes: "" });
      expect(workspace.task("exercise")).toMatchObject({
        notes: "Keep private Taskies notes",
        links: [{ app: "milestones", server: milestones, id: remoteId }],
      });
      expect(sync.links.milestonesView(setup.id)?.pending).toBeUndefined();
    } finally {
      sync.stop();
    }
  }
);

test("rejects an unrelated accepted id before touching the selected Taskies task", async () => {
  const setup = await fixture("unrelated");
  try {
    await expect(setup.select()).rejects.toThrow("Milestones did not confirm the selected task.");
    expect(setup.counts()).toEqual({ createAttempts: 1, localWrites: 0, accountAttempts: 0 });
  } finally {
    setup.sync.stop();
  }
});
