import "fake-indexeddb/auto";
import { beforeAll, expect, rs, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { IndexedDbStore } from "@web/store/indexeddb";
import { syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

const definition = {
  kind: "taskies",
  name: "Test",
  url: "https://example.invalid",
  order: 0,
} as const;

function barrier<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function openTabs() {
  const name = crypto.randomUUID();
  const first = await IndexedDbStore.open(name);
  const second = await IndexedDbStore.open(name);
  return {
    first,
    second,
    close: () => {
      first.close();
      second.close();
    },
  };
}

const acknowledge: Adapter = {
  async run({ account, changes }) {
    return {
      state: account.state,
      remote: {},
      meta: changes.map(({ entry }) => ({ id: entry.id, seq: 7 })),
      done: changes.map(({ entry }) => entry.id),
      accepted: new Set(changes.map(({ entry }) => entry.id)),
      warnings: [],
    };
  },
};

test("idle sync reads no workspace rows without overlooking a write from another tab", async () => {
  const { first, second, close } = await openTabs();
  try {
    const author = await Workspace.open(first);
    const authorSync = await Sync.open(author, first, { taskies: acknowledge });
    const account = await authorSync.addAccount(definition, "test-token");
    const calls: string[] = [];
    const reader = await Workspace.open(second);
    const readerSync = await Sync.open(reader, second, {
      taskies: {
        async run(input, current) {
          calls.push(...input.changes.map(({ data }) => String(data?.title ?? "")));
          return acknowledge.run(input, current);
        },
      },
    });
    const readRecords = rs.spyOn(second, "readSync");
    const loadRecords = rs.spyOn(second, "load");

    await readerSync.run(account.id);
    expect(readRecords).toHaveBeenCalledTimes(1);

    readRecords.mockClear();
    await readerSync.run(account.id);
    await readerSync.run(account.id);
    expect(readRecords).not.toHaveBeenCalled();
    expect(loadRecords).not.toHaveBeenCalled();

    const project = await author.addProject({ name: "Review", account: account.id });
    await author.addTask({ title: "Another tab’s task", projectId: project.id });
    await readerSync.run(account.id);
    expect(readRecords).toHaveBeenCalledTimes(1);
    expect(calls).toContain("Another tab’s task");
    expect((await first.loadDevice()).outbox).toEqual([]);

    readRecords.mockClear();
    await readerSync.run(account.id);
    expect(readRecords).not.toHaveBeenCalled();
    expect(loadRecords).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

test.each(["acceptance", "conflict", "acceptance during a rename"] as const)(
  "an older %s cannot discard a later edit from another tab",
  async (reply) => {
    const { first, second, close } = await openTabs();
    const wait = barrier<void>();
    try {
      const author = await Workspace.open(first);
      const authorSync = await Sync.open(author, first, { taskies: acknowledge });
      const account = await authorSync.addAccount(definition, "test-token");
      const project = await author.addProject({ name: "Review", account: account.id });
      const task = await author.addTask({ title: "Earlier", projectId: project.id });
      const id = syncKey(account.id, "tasks", task.id);
      const reader = await Workspace.open(second);
      const upload = barrier<string>();
      const delayed: Adapter = {
        async run(input, sent) {
          upload.release(String(input.changes.find(({ entry }) => entry.id === id)?.data?.title));
          await wait.promise;
          const output = await acknowledge.run(input, sent);
          if (reply === "conflict") {
            const accepted = new Set(output.accepted);
            accepted.delete(id);
            output.accepted = accepted;
            output.remote = { tasks: { put: [{ ...task, title: "Earlier remote draft" }] } };
          }
          return output;
        },
      };
      const readerSync = await Sync.open(reader, second, { taskies: delayed });
      const running = readerSync.run(account.id);
      expect(await Promise.race([upload.promise, running])).toBe("Earlier");
      await author.updateTask(task.id, { title: "Later" });
      if (reply === "acceptance during a rename") {
        await authorSync.renameAccount(account.id, "Renamed");
      }
      const pending = (await second.loadDevice()).outbox.find((row) => row.id === id);
      expect(pending).toBeDefined();
      wait.release();
      await running;
      const after = await first.loadDevice();
      expect(after.outbox).toEqual([pending]);
      expect(after.meta).toContainEqual({ id, seq: 7 });
      if (reply === "acceptance during a rename") expect(after.accounts[0]?.name).toBe("Renamed");

      const sent: string[] = [];
      const receiver: Adapter = {
        async run(input, current) {
          expect(input.meta.get(id)).toBe(7);
          sent.push(
            ...input.changes.flatMap(({ data }) => (data?.title ? [String(data.title)] : []))
          );
          return acknowledge.run(input, current);
        },
      };
      const reopened = await Workspace.open(first);
      expect(reopened.task(task.id)?.title).toBe("Later");
      const fresh = await Sync.open(reopened, first, { taskies: receiver });
      await fresh.run(account.id);
      expect(sent).toEqual(["Later"]);
      expect((await first.loadDevice()).outbox).toEqual([]);
    } finally {
      wait.release();
      close();
    }
  }
);

test("two tabs saving within the same millisecond get different ordered versions", async () => {
  const { first, second, close } = await openTabs();
  const clock = rs.spyOn(Date, "now").mockReturnValue(10000);
  try {
    const author = await Workspace.open(first);
    const firstSync = await Sync.open(author, first, { taskies: acknowledge });
    const account = await firstSync.addAccount(definition, "test-token");
    const project = await author.addProject({ name: "Review", account: account.id });
    const reader = await Workspace.open(second);
    await Sync.open(reader, second, { taskies: acknowledge });
    const earlier = await author.addTask({ title: "First", projectId: project.id });
    const later = await reader.addTask({ title: "Second", projectId: project.id });
    const entries = new Map((await first.loadDevice()).outbox.map((row) => [row.record, row]));
    expect(entries.get(earlier.id)?.at).toBe(entries.get(later.id)?.at);
    expect(entries.get(later.id)?.version).toBeGreaterThan(entries.get(earlier.id)?.version ?? 0);
  } finally {
    clock.mockRestore();
    close();
  }
});

test("a later tab edit uses the destination of an already accepted move", async () => {
  const { first, second, close } = await openTabs();
  try {
    const author = await Workspace.open(first);
    const authorSync = await Sync.open(author, first, { taskies: acknowledge });
    const account = await authorSync.addAccount(definition, "test-token");
    const source = await author.addProject({ name: "First List", account: account.id });
    const target = await author.addProject({ name: "Second List", account: account.id });
    const task = await author.addTask({ title: "Prepare", projectId: source.id });
    const state = {
      shares: {
        [source.id]: { role: "editor", owner: "first-owner" },
        [target.id]: { role: "editor", owner: "second-owner" },
      },
    };
    const reader = await Workspace.open(second);
    const acceptIntoList: Adapter = {
      async run(input, current) {
        return { ...(await acknowledge.run(input, current)), state };
      },
    };
    const readerSync = await Sync.open(reader, second, { taskies: acceptIntoList });
    await readerSync.run(account.id);
    const editor = await Workspace.open(first);
    await Sync.open(editor, first, { taskies: acknowledge });
    await editor.moveTask(task.id, { projectId: target.id });
    const id = syncKey(account.id, "tasks", task.id);
    expect((await first.loadDevice()).outbox.find((entry) => entry.id === id)?.sourceList).toBe(
      source.id
    );
    await readerSync.run(account.id);
    expect((await first.loadDevice()).outbox).toEqual([]);
    await editor.updateTask(task.id, { title: "Prepare Tomorrow" });
    expect((await first.loadDevice()).outbox.find((entry) => entry.id === id)?.sourceList).toBe(
      target.id
    );
  } finally {
    close();
  }
});

test("a synced attachment retries an interrupted save with its file and outbox intact", async () => {
  const { first, second, close } = await openTabs();
  try {
    const workspace = await Workspace.open(first);
    const sync = await Sync.open(workspace, first, { taskies: acknowledge });
    const account = await sync.addAccount(definition, "test-token");
    const project = await workspace.addProject({ name: "Files", account: account.id });
    const task = await workspace.addTask({ title: "Attach Receipt", projectId: project.id });
    await sync.run(account.id);

    const originalWrite = first.write.bind(first);
    let interrupted = false;
    first.write = async (...args) => {
      if (!interrupted && args[3]?.length && args[4] !== undefined) {
        interrupted = true;
        await second.write({}, { meta: { put: [{ id: "other-tab", seq: 1 }] } });
      }
      return originalWrite(...args);
    };
    const bytes = new TextEncoder().encode("receipt contents").buffer;
    const attachment = await workspace.addAttachment(task.id, {
      name: "receipt.txt",
      type: "text/plain",
      bytes,
    });
    expect(interrupted).toBe(true);
    expect((await first.load()).attachments).toEqual([attachment]);
    expect(await (await first.getBlob(attachment.id))?.text()).toBe("receipt contents");
    expect((await first.loadDevice()).outbox).toEqual([
      expect.objectContaining({
        kind: "attachments",
        record: attachment.id,
        version: expect.any(Number),
      }),
    ]);
  } finally {
    close();
  }
});
