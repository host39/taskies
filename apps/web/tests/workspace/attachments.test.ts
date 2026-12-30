import "fake-indexeddb/auto";
import { beforeAll, beforeEach, describe, expect, rstest, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { IndexedDbStore } from "@web/store/indexeddb";
import { MemoryStore } from "@web/store/memory";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

let store: MemoryStore;
let workspace: Workspace;

const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

function file(name: string, text = "hello", type = "text/plain") {
  return { name, type, bytes: new TextEncoder().encode(text).buffer };
}

async function text(id: string): Promise<string> {
  return (await workspace.blob(id))?.text() ?? "";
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
  test("opening another tab preserves a file saved after its startup snapshot", async () => {
    const first = await IndexedDbStore.open("attachment-during-startup");
    const second = await IndexedDbStore.open("attachment-during-startup");
    try {
      const author = await Workspace.open(first);
      const task = await author.addTask({ title: "Keep the receipt" });
      const load = second.load.bind(second);
      second.load = async () => {
        const snapshot = await load();
        await author.addAttachment(task.id, file("receipt.txt"));
        return snapshot;
      };

      await Workspace.open(second);

      const reopened = await Workspace.open(first);
      const [attachment] = reopened.snapshot().attachments;
      expect(attachment?.taskId).toBe(task.id);
      expect(await (attachment && (await reopened.blob(attachment.id))?.text())).toBe("hello");
    } finally {
      first.close();
      second.close();
    }
  });

  test("opening another tab keeps the file another tab can still undo deleting", async () => {
    const first = await IndexedDbStore.open("attachment-undo-across-tabs");
    const second = await IndexedDbStore.open("attachment-undo-across-tabs");
    try {
      const author = await Workspace.open(first);
      const task = await author.addTask({ title: "Keep the receipt" });
      const attachment = await author.addAttachment(task.id, file("receipt.txt"));
      await author.deleteAttachment(attachment.id);

      await Workspace.open(second);
      await author.undo();

      const reopened = await Workspace.open(first);
      expect(reopened.attachment(attachment.id)).toEqual(attachment);
      expect(await (await reopened.blob(attachment.id))?.text()).toBe("hello");
    } finally {
      first.close();
      second.close();
    }
  });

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

  test("deleting is undoable and stores the original bytes", async () => {
    const task = await workspace.addTask({ title: "Boiler" });
    const attachment = await workspace.addAttachment(task.id, file("a.txt"));
    await workspace.deleteAttachment(attachment.id);
    expect(workspace.getState().attachments).toEqual([]);
    expect(await text(attachment.id)).toBe("hello");
    await workspace.undo();
    expect(workspace.getState().attachments.map((row) => row.id)).toEqual([attachment.id]);

    expect(await text(attachment.id)).toBe("hello");
  });

  test("reclaims orphaned bytes only when no workspace still has Undo", async () => {
    let held = 0;
    rstest.stubGlobal("navigator", {
      locks: {
        request: async (
          _name: string,
          options: LockOptions,
          run: (lock: object | null) => Promise<void>
        ) => {
          if (options.ifAvailable && held) return run(null);
          held++;
          try {
            await run({});
          } finally {
            held--;
          }
        },
      },
    });
    const name = "attachment-orphan-cleanup";
    try {
      const first = await IndexedDbStore.open(name);
      let removedId: string;
      let keptId: string;
      try {
        const author = await Workspace.open(first);
        const task = await author.addTask({ title: "Receipts" });
        removedId = (await author.addAttachment(task.id, file("removed.txt"))).id;
        keptId = (await author.addAttachment(task.id, file("kept.txt"))).id;
        await author.deleteAttachment(removedId);

        const second = await IndexedDbStore.open(name);
        try {
          expect(await second.getBlob(removedId)).toBeDefined();
        } finally {
          second.close();
        }
      } finally {
        first.close();
      }

      const reopened = await IndexedDbStore.open(name);
      try {
        expect(await reopened.getBlob(removedId)).toBeUndefined();
        expect(await (await reopened.getBlob(keptId))?.text()).toBe("hello");
      } finally {
        reopened.close();
      }
    } finally {
      rstest.unstubAllGlobals();
    }
  });

  test("an import that cannot save its task leaves existing file bytes and metadata intact", async () => {
    const first = await IndexedDbStore.open("attachment-import-rollback");
    const second = await IndexedDbStore.open("attachment-import-rollback");
    try {
      const author = await Workspace.open(first);
      const task = await author.addTask({ title: "Before" });
      const attachment = await author.addAttachment(task.id, file("keep.txt"));
      const importer = await Workspace.open(second);
      await author.updateTask(task.id, { title: "From the other tab" });

      await expect(
        importer.importBackup(
          {
            tasks: { put: [{ ...task, title: "From backup" }] },
            attachments: { put: [{ ...attachment, name: "replace.txt" }] },
          },
          [{ id: attachment.id, bytes: file("replace.txt", "replace").bytes }]
        )
      ).rejects.toThrow("changed in another tab");
      expect((await first.load()).tasks[0]?.title).toBe("From the other tab");
      expect((await first.load()).attachments).toEqual([attachment]);
      expect(await (await first.getBlob(attachment.id))?.text()).toBe("hello");
    } finally {
      first.close();
      second.close();
    }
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
