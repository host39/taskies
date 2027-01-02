import { beforeAll, expect, test } from "@rstest/core";
import { answerMcp } from "@taskies/wasm/tools";
import { loadTestDomain, loadTestTools } from "@test/domain";
import { LOCAL } from "@web/assistant/access";
import { Toolbox } from "@web/assistant/tools";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestTools();
});

async function setup() {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store);
  const sync = await Sync.open(workspace, store, {
    taskies: {
      async run() {
        throw new Error("Offline");
      },
    },
  });
  const account = await sync.addAccount(
    { kind: "taskies", name: "Work", url: "https://work.example", order: 0 },
    "fixture"
  );
  const target = await workspace.addProject({ name: "Shared Work", account: account.id });
  const source = await workspace.addProject({ name: "Local Work", account: "" });
  const toolbox = new Toolbox(workspace, answerMcp, () => ({
    source: account,
    accounts: [account],
    allowed: new Set([LOCAL]),
    hidden: new Set(),
  }));
  return { store, workspace, sync, account, target, source, toolbox };
}

test("refuses to reparent a local project underneath a synced project", async () => {
  const { store, workspace, sync, target, source, toolbox } = await setup();
  try {
    await workspace.addTask({ title: "Keep locally", projectId: source.id });
    const before = await store.load();
    const queued = await store.readQueue();
    const { result } = await toolbox.run(
      { id: "parent", name: "update_project", input: { id: source.id, parentId: target.id } },
      async () => true
    );

    expect(result).toMatchObject({
      isError: true,
      text: "Move the project to the other account before changing its parent.",
    });
    expect(await store.load()).toEqual(before);
    expect(await store.readQueue()).toEqual(queued);
  } finally {
    sync.stop();
  }
});

test.each(["update_task", "update_tasks"])(
  "%s shows and queues every record of a task move and undoes it together",
  async (name) => {
    const { store, workspace, sync, account, target, source, toolbox } = await setup();
    try {
      const task = await workspace.addTask({ title: "Review tickets", projectId: source.id });
      const child = await workspace.addTask({ title: "Check receipt", parentId: task.id });
      const bytes = new TextEncoder().encode("Receipt").buffer;
      const file = await workspace.addAttachment(child.id, {
        name: "receipt.txt",
        type: "text/plain",
        bytes,
      });
      const time = await workspace.addEntry({ taskId: task.id, startedAt: 1_000, minutes: 5 });
      const { result } = await toolbox.run(
        {
          id: "move",
          name,
          input: {
            ...(name === "update_task" ? { id: task.id } : { ids: [task.id] }),
            projectId: target.id,
          },
        },
        async (proposal) => {
          expect(proposal.records).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: task.id }),
              expect.objectContaining({ id: child.id }),
              expect.objectContaining({ id: file.id, name: "receipt.txt" }),
              expect.objectContaining({ id: time.id, kind: "timeEntries" }),
            ])
          );
          return true;
        }
      );

      expect(result.applied).toBe(true);
      const records = [
        syncKey(account.id, "tasks", task.id),
        syncKey(account.id, "tasks", child.id),
        syncKey(account.id, "attachments", file.id),
        syncKey(account.id, "timeEntries", time.id),
      ];
      expect((await store.readQueue()).outbox.map(({ id }) => id)).toEqual(
        expect.arrayContaining(records)
      );
      expect(workspace.task(child.id)?.projectId).toBe(target.id);
      expect(await (await store.getBlob(file.id))?.arrayBuffer()).toEqual(bytes);

      await workspace.undo();
      expect(workspace.task(task.id)?.projectId).toBe(source.id);
      expect(workspace.task(child.id)?.projectId).toBe(source.id);
      expect(workspace.attachment(file.id)).toEqual(file);
      expect(workspace.snapshot().timeEntries).toContainEqual(time);
      expect(await (await store.getBlob(file.id))?.arrayBuffer()).toEqual(bytes);
    } finally {
      sync.stop();
    }
  }
);

test.each(["missing file", "unreviewed time entry"])(
  "refuses an approved task move because of %s",
  async (reason) => {
    const { store, workspace, sync, target, source, toolbox } = await setup();
    try {
      const task = await workspace.addTask({ title: "Keep locally", projectId: source.id });
      const file = await workspace.addAttachment(task.id, {
        name: "receipt.txt",
        type: "text/plain",
        bytes: new TextEncoder().encode("Receipt").buffer,
      });
      const queued = await store.readQueue();
      const { result } = await toolbox.run(
        {
          id: "move",
          name: "update_task",
          input: { id: task.id, projectId: target.id },
        },
        async () => {
          if (reason === "missing file") await store.deleteBlobs([file.id]);
          else {
            const otherTab = await Workspace.open(store);
            await otherTab.addEntry({ taskId: task.id, startedAt: 1_000, minutes: 5 });
          }
          return true;
        }
      );

      expect(result.isError).toBe(true);
      expect(result.text).toContain(
        reason === "missing file"
          ? "attachment could not be downloaded or verified"
          : "records changed"
      );
      expect((await store.load()).tasks).toContainEqual(task);
      expect((await store.readQueue()).outbox).toEqual(queued.outbox);
    } finally {
      sync.stop();
    }
  }
);
