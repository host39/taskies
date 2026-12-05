import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { MemoryStore } from "@web/store/memory";
import { loadTestDomain } from "@web/testing/domain";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

let store: MemoryStore;
let workspace: Workspace;

const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

function file(name: string, text = "hello", type = "text/plain") {
  return { name, type, bytes: new TextEncoder().encode(text).buffer };
}

async function text(id: string): Promise<string> {
  return new TextDecoder().decode(await workspace.blob(id));
}

beforeEach(async () => {
  store = new MemoryStore();
  let next = 0;
  let clock = 100;
  workspace = await Workspace.open(
    store,
    () => clock++,
    () => `id-${++next}`
  );
});

describe("attachments", () => {
  test("attaching stores a clean record and the bytes", async () => {
    const task = await workspace.addTask({ title: "Boiler" });
    const attachment = await workspace.addAttachment(task.id, file("../notes/Scan.TXT"));
    expect(attachment).toMatchObject({
      taskId: task.id,
      name: "Scan.TXT",
      mimeType: "text/plain",
      size: 5,
      sha256: HELLO_SHA,
    });
    expect((await store.load()).attachments).toEqual([attachment]);
    expect(await text(attachment.id)).toBe("hello");
    expect(workspace.getState().undo?.label).toBe("File attached");
  });

  test("refuses files over the limit and stores nothing", async () => {
    const task = await workspace.addTask({ title: "Big" });
    const big = { name: "big.bin", type: "", bytes: new ArrayBuffer(25 * 1024 * 1024 + 1) };
    await expect(workspace.addAttachment(task.id, big)).rejects.toThrow("larger than 25 MiB");
    expect(workspace.getState().attachments).toEqual([]);
  });

  test("deleting is undoable and keeps the bytes until the next start", async () => {
    const task = await workspace.addTask({ title: "Boiler" });
    const attachment = await workspace.addAttachment(task.id, file("a.txt"));
    await workspace.deleteAttachment(attachment.id);
    expect(workspace.getState().attachments).toEqual([]);
    expect(await text(attachment.id)).toBe("hello");
    await workspace.undo();
    expect(workspace.getState().attachments.map((row) => row.id)).toEqual([attachment.id]);

    await workspace.deleteAttachment(attachment.id);
    const reopened = await Workspace.open(store);
    expect(await reopened.blob(attachment.id)).toBeUndefined();
  });

  test("deleting a task deletes its attachments, and undo brings them back", async () => {
    const task = await workspace.addTask({ title: "Trip" });
    const child = await workspace.addTask({ title: "Tickets", parentId: task.id });
    await workspace.addAttachment(child.id, file("ticket.pdf", "pdf", "application/pdf"));
    await workspace.deleteTask(task.id);
    expect((await store.load()).attachments).toEqual([]);
    await workspace.undo();
    expect((await store.load()).attachments).toHaveLength(1);
  });

  test("an imported backup stores the files of the attachments it adds", async () => {
    const task = await workspace.addTask({ title: "Restore" });
    const record = {
      id: "a9",
      taskId: task.id,
      name: "a.txt",
      mimeType: "text/plain",
      size: 5,
      sha256: HELLO_SHA,
      createdAt: 1,
      updatedAt: 1,
    };
    const bytes = new TextEncoder().encode("hello").buffer;
    await workspace.importBackup({ attachments: { put: [record] } }, [
      { id: "a9", bytes },
      { id: "stray", bytes },
    ]);
    expect(await text("a9")).toBe("hello");
    expect(await workspace.blob("stray")).toBeUndefined();
    expect(workspace.attachment("a9")).toEqual(record);
  });
});
