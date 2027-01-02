import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes } from "@taskies/contracts";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import type { PeerPush } from "@web/sync/peer";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const taskies = "https://tasks.example.org";
const milestones = "https://plan.example.org";
const projectId = "01934567-89ab-7cde-8fab-123456789ab1";
const otherProjectId = "01934567-89ab-7cde-8fab-123456789ab2";
const parentId = "01934567-89ab-7cde-8fab-123456789ab3";
const subtaskId = "01934567-89ab-7cde-8fab-123456789ab4";

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
  rstest.restoreAllMocks();
});

test("scopes a project to selected tasks and leaves records linked when the mapping is removed", async () => {
  const store = new MemoryStore();
  let selectedLocalId = "";
  let time = 1_000;
  let remoteTitle = "Plan";
  const adapter: Adapter = {
    async run({ account, changes }) {
      return {
        memory: milestonesVault(),
        state: {},
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
        remote: {},
        meta: selectedLocalId
          ? [{ id: syncKey(account.id, "tasks", selectedLocalId), seq: 10 }]
          : [],
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, { taskies: adapter }, { now: () => time });
    return { workspace, sync };
  }
  const seed = await open();
  const { id } = await seed.sync.addAccount(
    { kind: "taskies", name: "Tasks", url: taskies, order: 0 },
    "account"
  );
  const target = await seed.workspace.addProject({ name: "Tracking", account: id });
  const unrelated = await seed.workspace.addProject({ name: "Other", account: id });
  const local = await seed.workspace.addTask({
    projectId: target.id,
    title: "Check",
    notes: "Local notes",
  });
  const outside = await seed.workspace.addTask({ projectId: unrelated.id, title: "Outside" });
  selectedLocalId = local.id;
  const remote = {
    id: subtaskId,
    projectId,
    parentId,
    title: "Check",
    notes: "Peer notes",
    links: [],
  };
  let remoteSeq = 3;
  let invalidPreview = false;
  const reads: string[] = [];
  const writes: PeerPush[] = [];
  function projectPreview(cursor: number) {
    return Response.json({
      cursor: remoteSeq,
      accepted: [],
      rejected: [],
      more: false,
      pull: [
        {
          kind: "projects",
          id: projectId,
          seq: 1,
          updatedAt: 1,
          data: { id: projectId, name: remoteTitle, archived: false },
        },
        {
          kind: "tasks",
          id: parentId,
          seq: 2,
          updatedAt: 1,
          data: { id: parentId, title: "Parent", projectId },
        },
        {
          kind: "tasks",
          id: subtaskId,
          seq: remoteSeq,
          updatedAt: 1,
          data: { ...remote, projectId: invalidPreview ? otherProjectId : remote.projectId },
        },
      ].filter((row) => row.seq > cursor),
    });
  }
  function exchange(init: RequestInit) {
    const {
      taskId,
      projectId: scope,
      cursor,
      push,
    } = JSON.parse(String(init.body)) as {
      projectId?: string;
      cursor: number;
      taskId?: string;
      push: PeerPush[];
    };
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer peer");
    if (!taskId) {
      expect(scope ?? projectId).toBe(projectId);
      expect(push).toEqual([]);
      reads.push(scope ?? "account");
      return projectPreview(cursor);
    }
    expect(taskId).toBe(subtaskId);
    if (scope) {
      expect(scope).toBe(projectId);
      expect(push).toEqual([]);
      if (remote.projectId !== scope)
        return Response.json({ cursor: 0, rejected: [], accepted: [], pull: [], more: false });
    }
    reads.push(subtaskId);
    const [change] = push;
    if (change) {
      expect(change.base).toBe(remoteSeq);
      writes.push(change);
      Object.assign(remote, change.data);
      remoteSeq++;
    }
    return Response.json({
      cursor: remoteSeq,
      rejected: [],
      more: false,
      accepted: change ? [{ kind: "tasks", id: subtaskId, seq: remoteSeq }] : [],
      pull: change
        ? []
        : [{ kind: "tasks", id: subtaskId, seq: remoteSeq, updatedAt: 1, data: remote }],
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
          projectPreviews: true,
        });
      case milestones + apiRoutes.sync:
        return exchange(init);
      default:
        throw new Error(`Unexpected request: ${url}`);
    }
  });

  await seed.sync.links.connect(id, "milestones", milestones, "peer");
  await seed.sync.links.pairMilestonesProject(id, {
    localProjectId: target.id,
    remoteProjectId: projectId,
  });
  expect(reads).toEqual([projectId]);
  expect(writes).toEqual([]);
  expect(seed.sync.links.milestonesViews(id)).toEqual([]);
  expect(seed.sync.links.milestonesProjectView(id)?.lastTaskSyncAt).toBeUndefined();
  seed.sync.stop();

  const { sync, workspace } = await open();
  try {
    expect(sync.links.milestonesProjectView(id)).toMatchObject({
      localProjectId: target.id,
      remoteProjectId: projectId,
      remoteTitle: "Plan",
    });
    const preview = await sync.links.previewMilestonesProject(id);
    expect(preview.selectable).toEqual([
      { id: parentId, title: "Plan / Parent" },
      { id: subtaskId, title: "Plan / Parent / Check" },
    ]);
    invalidPreview = true;
    await expect(sync.links.previewMilestonesProject(id)).rejects.toThrow("invalid sync response");
    invalidPreview = false;
    const selection = {
      localId: local.id,
      remoteId: subtaskId,
      admitToProject: true,
    };
    await expect(
      sync.links.pairMilestones(id, {
        ...selection,
        localId: outside.id,
      })
    ).rejects.toThrow("paired projects");
    expect(writes).toEqual([]);
    await sync.links.pairMilestones(id, selection);
    expect(writes).toHaveLength(1);
    expect(remote).toMatchObject({ parentId, notes: "Peer notes" });
    expect(workspace.task(local.id)?.notes).toBe("Local notes");
    expect(sync.links.milestonesView(id)?.admitted).toBe(true);
    expect(sync.links.milestonesProjectView(id)?.lastTaskSyncAt).toBe(1_000);
    const beforeRemoving = reads.length;
    await sync.links.setMilestonesProjectAdmission(id, local.id, false);
    expect(reads).toHaveLength(beforeRemoving);
    expect(sync.links.milestonesView(id)?.admitted).toBe(false);
    time = 2_000;
    await sync.links.syncMilestonesTitle(id);
    await workspace.updateTask(local.id, { title: "Standalone edit" });
    await sync.runAll(true);
    expect(reads.at(-2)).toBe("account");
    expect(writes).toHaveLength(2);
    expect(sync.links.milestonesProjectView(id)?.lastTaskSyncAt).toBe(1_000);

    await sync.links.setMilestonesProjectAdmission(id, local.id, true);
    expect(sync.links.milestonesView(id)?.admitted).toBe(true);
    expect(writes).toHaveLength(2);
    await expect(sync.links.reviewMilestonesDeletion(id, local.id)).rejects.toThrow(
      "does not synchronize deletions"
    );
    time = 3_000;
    await workspace.updateTask(local.id, { title: "Admitted edit" });
    await sync.runAll(true);
    expect(reads.at(-2)).toBe(projectId);
    expect(writes).toHaveLength(3);
    expect(sync.links.milestonesProjectView(id)?.lastTaskSyncAt).toBe(3_000);
    const observer = await open();
    expect(observer.sync.links.milestonesProjectView(id)?.lastTaskSyncAt).toBe(3_000);
    observer.sync.stop();

    time = 4_000;
    remoteTitle = "Renamed plan";
    await sync.links.previewMilestonesProject(id);
    await sync.links.pairMilestonesProject(id, {
      localProjectId: target.id,
      remoteProjectId: projectId,
    });
    await sync.runAll(true);
    expect(sync.links.milestonesProjectView(id)).toMatchObject({
      lastTaskSyncAt: 3_000,
      remoteTitle: "Renamed plan",
    });

    remote.projectId = otherProjectId;
    remoteSeq++;
    await workspace.updateTask(local.id, { title: "Changed after move" });
    await sync.runAll(true);
    expect(writes).toHaveLength(3);
    expect(sync.links.milestonesProjectView(id)?.lastTaskSyncAt).toBe(3_000);
    await expect(sync.links.refreshMilestones(id, { localId: local.id })).rejects.toThrow(
      "may have moved"
    );
    const saved = (await workspace.deviceSecrets()).find(
      ({ id: key }) => key === milestonesPairPrefix + id
    );
    expect(saved?.secret.match(/"token"/g)).toHaveLength(1);
    const before = reads.length;
    await sync.links.removeMilestonesProject(id);
    expect(reads).toHaveLength(before);
    expect(writes).toHaveLength(3);
    expect(sync.links.milestonesProjectView(id)).toBeUndefined();
    expect(sync.links.milestonesView(id)?.admitted).toBe(false);
    expect(workspace.task(local.id)?.links).toEqual([
      { app: "milestones", server: milestones, id: subtaskId },
    ]);
    expect(remote.links).toEqual([{ app: "taskies", server: taskies, id: local.id }]);
    expect(workspace.task(outside.id)?.links ?? []).toEqual([]);
  } finally {
    sync.stop();
  }
});
