import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes, type PairedLabelRequest } from "@taskies/contracts";
import type { Label } from "@taskies/wasm";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import type { MilestonesLabelEdit } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const remoteProjectId = "01934567-89ab-7cde-8fab-123456789ab1";
const remoteTaskId = "01934567-89ab-7cde-8fab-123456789ab2";
const remoteLabelId = "01934567-89ab-7cde-8fab-123456789ab3";
const otherLabelId = "01934567-89ab-7cde-8fab-123456789ab4";

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
});

test("recovers a partial label pair and adds only the reviewed assignment", async () => {
  const store = new MemoryStore();
  let label: Label | undefined;
  let taskId = "";
  let labelBase = 20;
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: label ? { labels: { put: [label] } } : {},
        meta: label
          ? [
              { id: syncKey(account.id, "labels", label.id), seq: labelBase },
              { id: syncKey(account.id, "tasks", taskId), seq: 10 },
            ]
          : [],
      };
    },
  };
  const workspace = await Workspace.open(store);
  const setup = await Sync.open(workspace, store, { taskies: adapter });
  const { id } = await setup.addAccount(
    { kind: "taskies", name: "Tasks", url: taskies, order: 0 },
    "account"
  );
  await workspace.setHomeAccount(id);
  const project = await workspace.addProject({ name: "Local", account: id });
  label = await workspace.addLabel("Local-label");
  const task = await workspace.addTask({
    projectId: project.id,
    title: "Walk",
    labels: [label.id],
  });
  taskId = task.id;
  const binding = { server: milestones, taskies, owner: "owner", userId: "planner", token: "peer" };
  await workspace.applyRemote(
    {
      tasks: {
        put: [{ ...task, links: [{ app: "milestones", server: milestones, id: remoteTaskId }] }],
      },
    },
    {
      secrets: {
        put: [
          {
            id: milestonesPairPrefix + id,
            secret: JSON.stringify({
              version: 1,
              binding,
              project: { localProjectId: project.id, remoteProjectId, remoteTitle: "Remote" },
              pairs: [{ localId: task.id, remoteId: remoteTaskId, sequence: 10, admitted: true }],
            }),
          },
        ],
      },
    }
  );
  setup.stop();
  const sync = await Sync.open(workspace, store, { taskies: adapter });

  const destination = {
    id: remoteLabelId,
    name: "Different remote name",
    projectId: remoteProjectId,
    links: [] as { app: string; id: string; server: string }[],
  };
  const remoteLabels = [otherLabelId];
  let remoteTaskBase = 10;
  let remoteLabelBase = 30;
  let failPairingOnce = true;
  let missing = false;
  let sourceProof = false;
  let assignments = 0;
  const page = (cursor: number, pull: unknown[] = [], accepted: unknown[] = []) =>
    Response.json({ cursor, accepted, rejected: [], more: false, pull });

  function source(init: RequestInit) {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer account");
    const input: PairedLabelRequest = JSON.parse(String(init.body));
    expect(input).toMatchObject({
      id: label?.id,
      taskId,
      taskBase: 10,
      base: labelBase,
      remoteTask: remoteTaskId,
      remoteLabel: remoteLabelId,
    });
    if (input.verifyAssignment) {
      expect(label?.links?.[0]?.id).toBe(remoteLabelId);
      sourceProof = true;
    } else if (label && !label.links?.length) {
      label = { ...label, links: [{ app: "milestones", server: milestones, id: remoteLabelId }] };
      labelBase++;
    }
    return page(labelBase, [], [{ kind: "labels", id: input.id, seq: labelBase }]);
  }

  function writeDestination(change: MilestonesLabelEdit) {
    expect(change).toMatchObject({
      labelId: remoteLabelId,
      base: remoteLabelBase,
      taskId: remoteTaskId,
      taskBase: remoteTaskBase,
      taskiesLabelId: label?.id,
    });
    if (change.assignProjectId) {
      expect(change.assignProjectId).toBe(remoteProjectId);
      expect(sourceProof).toBe(true);
      if (!remoteLabels.includes(remoteLabelId)) {
        remoteLabels.push(remoteLabelId);
        remoteTaskBase++;
        assignments++;
      }
      return page(remoteTaskBase, [], [{ kind: "tasks", id: remoteTaskId, seq: remoteTaskBase }]);
    }
    if (failPairingOnce) {
      failPairingOnce = false;
      return new Response(null, { status: 503 });
    }
    destination.links = [{ app: "taskies", server: taskies, id: change.taskiesLabelId }];
    remoteLabelBase++;
    return page(remoteLabelBase, [], [{ kind: "labels", id: remoteLabelId, seq: remoteLabelBase }]);
  }

  function destinationRequest(init: RequestInit) {
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer peer");
    expect(headers.get("X-Taskies-Link")).toBe("1");
    const input = JSON.parse(String(init.body));
    if (input.labelsProjectId) {
      expect(input.labelsProjectId).toBe(remoteProjectId);
      return missing
        ? page(0)
        : page(remoteLabelBase, [
            {
              kind: "labels",
              id: remoteLabelId,
              seq: remoteLabelBase,
              updatedAt: 1,
              data: destination,
            },
          ]);
    }
    if (input.taskId) {
      expect(input.projectId).toBe(remoteProjectId);
      return page(remoteTaskBase, [
        {
          kind: "tasks",
          id: remoteTaskId,
          seq: remoteTaskBase,
          updatedAt: 1,
          data: {
            id: remoteTaskId,
            projectId: remoteProjectId,
            title: "Walk",
            notes: "",
            labels: remoteLabels,
            links: [{ app: "taskies", server: taskies, id: taskId }],
          },
        },
      ]);
    }
    return writeDestination(input.pairedLabel);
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
          labelLinks: true,
        });
      case taskies + apiRoutes.pairedLabel:
        return source(init);
      case milestones + apiRoutes.sync:
        return destinationRequest(init);
      default:
        throw new Error(`Unexpected request ${url}`);
    }
  });

  try {
    const labelId = label.id;
    const edit = (action: "pair" | "add") =>
      sync.links.editMilestonesLabel(id, taskId, labelId, remoteLabelId, action);
    await expect(edit("pair")).rejects.toThrow("may be incomplete");
    await expect(edit("add")).rejects.toThrow("Finish linking");
    expect(remoteLabels).toEqual([otherLabelId]);
    const partial = await sync.links.milestonesLabelChoices(id, taskId);
    expect(partial.taskies[0].linkedId).toBe(remoteLabelId);
    expect(partial.milestones[0].linkedId).toBeUndefined();
    await edit("pair");
    expect(assignments).toBe(0);
    await edit("add");
    await edit("add");
    expect(remoteLabels).toEqual([otherLabelId, remoteLabelId]);
    expect(assignments).toBe(1);
    expect((await sync.links.milestonesLabelChoices(id, taskId)).milestones[0].assigned).toBe(true);
    missing = true;
    await expect(edit("add")).rejects.toThrow("unavailable");
    expect(assignments).toBe(1);
  } finally {
    sync.stop();
  }
});
