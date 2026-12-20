import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedTaskCreate, type PushChange } from "@taskies/contracts";
import type { Task } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { Peer } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const owner = "7fd55387-74eb-4cbc-b070-518435babfc9";
const planner = "5dd911bc-59fa-450f-8b10-d472dd0316ec";
const remoteId = "01934567-89ab-7cde-8fab-123456789abc";
const localId = "milestones-8fb14e37746471ca32c7581a268d83148778b10ebccda7da0b1739771b515d23";

beforeAll(loadTestDomain);
afterEach(() => {
  rstest.unstubAllGlobals();
  rstest.restoreAllMocks();
});

async function fixture({ loseAccount = false, loseMilestones = false } = {}) {
  const store = new MemoryStore();
  const remote = {
    id: remoteId,
    title: "Cycle",
    notes: "Keep these notes",
    links: [] as Task["links"],
  };
  let local: Task | undefined;
  let remoteSeq = 10;
  let createRequests = 0;
  let peerWrites = 0;
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        state: {},
        vault: null,
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: local ? { tasks: { put: [local] } } : {},
        meta: local ? [{ id: syncKey(account.id, "tasks", local.id), seq: 12 }] : [],
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, { taskies: adapter });
    return { workspace, sync };
  }
  function create(init: RequestInit) {
    const { pairedCreate }: { pairedCreate: PairedTaskCreate } = JSON.parse(String(init.body));
    expect(pairedCreate).toEqual({
      projectId: project.id,
      title: "Cycle",
      server: milestones,
      peerUserId: planner,
      remoteId,
    });
    createRequests++;
    local ??= {
      ...template,
      id: localId,
      links: [{ app: "milestones", server: milestones, id: remoteId }],
    };
    if (loseAccount && createRequests === 1) throw new Error("Lost account response after commit");
    return Response.json({
      cursor: 12,
      accepted: [{ kind: "tasks", id: local.id, seq: 12 }],
      rejected: [],
      pull: [],
      more: false,
    });
  }
  function link(init: RequestInit) {
    const { push }: { push: PushChange[] } = JSON.parse(String(init.body));
    if (push.length) {
      expect(push[0]).toMatchObject({
        kind: "tasks",
        id: remoteId,
        base: remoteSeq,
        data: { ...remote, links: [{ app: "taskies", server: taskies, id: localId }] },
      });
      remote.links = [{ app: "taskies", server: taskies, id: localId }];
      remoteSeq++;
      peerWrites++;
      if (loseMilestones && peerWrites === 1)
        throw new Error("Lost Milestones response after commit");
    }
    return Response.json({
      cursor: remoteSeq,
      accepted: push.length ? [{ kind: "tasks", id: remoteId, seq: remoteSeq }] : [],
      rejected: [],
      more: false,
      pull: push.length
        ? []
        : [{ kind: "tasks", id: remoteId, seq: remoteSeq, updatedAt: 10, data: remote }],
    });
  }
  rstest.spyOn(Peer.prototype, "pair").mockResolvedValue({ token: "peer", userId: planner });
  rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    switch (url) {
      case taskies + apiRoutes.me:
        return Response.json({ data: { id: owner, pending: false } });
      case milestones + apiRoutes.me:
        return Response.json({ data: { id: planner, pending: false } });
      case milestones + apiRoutes.logout:
        return new Response(null, { status: 204 });
      case `${milestones}/api/v1/links/taskies`:
        return Response.json({
          app: "milestones",
          enabled: true,
          mode: "pull",
          referenceWrites: true,
        });
      case taskies + apiRoutes.syncStatus:
        return Response.json({ data: { seq: 11, counts: {}, pairedTaskCreates: true } });
      case taskies + apiRoutes.sync:
        return create(init);
      case milestones + apiRoutes.sync:
        return link(init);
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });
  const first = await open();
  const { id } = await first.sync.addAccount(
    { kind: "taskies", name: "Tasks", url: taskies, order: 0 },
    "local"
  );
  const project = await first.workspace.addProject({ name: "Health", account: id });
  const template = await first.workspace.addTask({ title: "Cycle", projectId: project.id });
  await first.workspace.deleteTask(template.id);
  return {
    ...first,
    open,
    id,
    remote,
    select: (projectId = project.id) =>
      first.sync.links.pairMilestones(id, milestones, "planner", "password", {
        projectId,
        remoteId,
        owner: planner,
      }),
    counts: () => ({ createRequests, peerWrites }),
  };
}

test.each(["account", "milestones"])(
  "recovers a selected task after the %s response is lost",
  async (lost) => {
    const setup = await fixture({
      loseAccount: lost === "account",
      loseMilestones: lost === "milestones",
    });
    await expect(setup.select()).rejects.toThrow();
    expect(setup.sync.links.milestonesView(setup.id)?.pending).toBe("add");
    setup.sync.stop();

    const { sync, workspace } = await setup.open();
    try {
      await sync.links.refreshMilestones(setup.id);
      expect(setup.counts()).toEqual({ createRequests: 2, peerWrites: 1 });
      expect(workspace.snapshot().tasks).toEqual([
        expect.objectContaining({
          id: localId,
          title: "Cycle",
          notes: "",
          links: [{ app: "milestones", server: milestones, id: remoteId }],
        }),
      ]);
      expect(setup.remote.notes).toBe("Keep these notes");
      expect(sync.links.milestonesView(setup.id)?.pending).toBeUndefined();
      await sync.links.refreshMilestones(setup.id);
      expect(setup.counts()).toEqual({ createRequests: 2, peerWrites: 1 });
    } finally {
      sync.stop();
    }
  }
);

test("refuses a project outside this account before performing a write", async () => {
  const setup = await fixture();
  try {
    const project = await setup.workspace.addProject({ name: "Local work" });
    await expect(setup.select(project.id)).rejects.toThrow(
      "Choose a task or project from this Taskies account."
    );
    expect(setup.counts()).toEqual({ createRequests: 0, peerWrites: 0 });
  } finally {
    setup.sync.stop();
  }
});
