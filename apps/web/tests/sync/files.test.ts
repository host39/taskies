import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import type { Account, Attachment } from "@taskies/wasm";
import { importFileKey, newFileKey, sealFile, sealRecord } from "@taskies/wasm/crypto";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { testVault } from "@test/vault";
import { storage } from "@web/components/Attachments/files";
import { MemoryStore } from "@web/store/memory";
import { blobKey, syncKey } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { TaskiesAdapter } from "@web/sync/taskies";
import { type Adapter, type Files, type RunInput, SyncError } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

let key: ReturnType<typeof testVault>["keys"];

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
  key = testVault().keys;
});

const ACCOUNT: Account = {
  id: "a1",
  kind: "taskies",
  name: "Server",
  url: "https://tasks.example.com/",
  username: "",
  state: { cursor: 0 },
  order: 0,
  createdAt: 1,
  updatedAt: 1,
};

const RECORD: Attachment = {
  id: "f1",
  taskId: "t1",
  name: "a.txt",
  mimeType: "text/plain",
  size: 5,
  sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  createdAt: 1,
  updatedAt: 1,
};

describe("Taskies attachment files", () => {
  type Call = { url: string; init: RequestInit };

  function server(...responses: Response[]) {
    const calls: Call[] = [];
    const adapter = new TaskiesAdapter(async (url, init = {}) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error("offline");
      return next;
    });
    return { calls, files: adapter.files };
  }

  const file = new Blob(["hello"]);

  function input(attachment = RECORD, fileKey = newFileKey()) {
    const attachmentRecord = sealRecord(key, "attachments", attachment.id, {
      ...attachment,
      key: fileKey,
    });
    return { account: ACCOUNT, secret: "tok", key, attachment, attachmentRecord, file };
  }

  test("a missing sealed record blocks upload before any request", async () => {
    const { calls, files } = server();
    await expect(
      files.upload({ account: ACCOUNT, secret: "tok", key, attachment: RECORD, file })
    ).rejects.toThrow("could not be decrypted");
    expect(calls).toEqual([]);
  });

  test("uploads the file encrypted", async () => {
    const { calls, files } = server(new Response("{}", { status: 200 }));
    const upload = input();
    expect(await files.upload(upload)).toBe(true);
    expect(calls[0]?.url).toBe("https://tasks.example.com/api/v1/attachments/f1");
    expect(calls[0]?.init.method).toBe("PUT");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer tok");
    const sent = await new Response(calls[0]?.init.body).text();
    expect(sent).not.toContain("hello");
  });

  test("waits for the record on 404 and reports refusals", async () => {
    const refused = new Response(
      JSON.stringify({ error: "Your storage is full.", code: "QUOTA_EXCEEDED" }),
      { status: 507 }
    );
    const { files } = server(new Response("", { status: 404 }), refused);
    const upload = input();
    expect(await files.upload(upload)).toBe(false);
    await expect(files.upload(upload)).rejects.toThrow("Your storage is full.");
  });

  test("downloads, decrypts and signs out on 401", async () => {
    const fileKey = newFileKey();
    const sealed = await sealFile(importFileKey(fileKey), "a/b", file);
    const { calls, files } = server(
      new Response(sealed, { status: 200 }),
      new Response("{}", { status: 401 })
    );
    const data = await files.download(input({ ...RECORD, id: "a/b" }, fileKey));
    expect(await data.text()).toBe("hello");
    expect(calls[0]?.url).toBe("https://tasks.example.com/api/v1/attachments/a%2Fb");
    const error = await files
      .download({ account: ACCOUNT, secret: "tok", attachment: RECORD })
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).status).toBe("signedOut");
  });
});

class FakeFiles implements Files {
  uploads: string[] = [];
  stored = new Map<string, Blob>();
  known = true;
  failure: Error | undefined;

  async upload({ attachment, file }: { attachment: Attachment; file: Blob }) {
    if (this.failure) throw this.failure;
    if (!this.known) return false;
    this.uploads.push(attachment.id);
    this.stored.set(attachment.id, file);
    return true;
  }

  async download({ attachment }: { attachment: Attachment }) {
    const file = this.stored.get(attachment.id);
    if (!file) throw new SyncError("Not found", "error");
    return file;
  }
}

class FakeAdapter implements Adapter {
  files = new FakeFiles();
  confirm = true;
  async run(input: RunInput) {
    return {
      state: {},
      remote: {},
      meta: this.confirm
        ? input.changes.filter(({ data }) => data).map(({ entry }) => ({ id: entry.id, seq: 1 }))
        : [],
      done: input.changes.map((change) => change.entry.id),
      warnings: [],
    };
  }
}

describe("sync engine and attachment files", () => {
  let store: MemoryStore;
  let workspace: Workspace;
  let adapter: FakeAdapter;
  let sync: Sync;

  beforeEach(async () => {
    store = new MemoryStore();
    let next = 0;
    workspace = await Workspace.open(
      store,
      () => 1_000,
      () => `id-${++next}`
    );
    adapter = new FakeAdapter();
    sync = await Sync.open(workspace, store, { taskies: adapter }, { now: () => 1_000 });
  });

  async function attached() {
    const account = await sync.addAccount(
      { kind: "taskies", name: "Server", url: "https://tasks.example.com", order: 0 },
      "token"
    );
    const project = await workspace.addProject({ name: "Work", account: account.id });
    const task = await workspace.addTask({ title: "Boiler", projectId: project.id });
    const bytes = new TextEncoder().encode("hello").buffer;
    const attachment = await workspace.addAttachment(task.id, {
      name: "a.txt",
      type: "text/plain",
      bytes,
    });
    return { account: account.id, attachment };
  }

  test("uploads a file once its record synced, and only once", async () => {
    const { account, attachment } = await attached();
    await sync.run(account);
    expect(adapter.files.uploads).toEqual([attachment.id]);
    expect((await store.loadDevice()).meta).toContainEqual({
      id: blobKey(account, attachment.id),
      seq: 1,
    });
    await sync.run(account);
    expect(adapter.files.uploads).toEqual([attachment.id]);
    expect(sync.synced(attachment.id)).toBe(true);
  });

  test("keeps bytes local without confirmation of the attachment record", async () => {
    const { account, attachment } = await attached();
    adapter.confirm = false;
    await sync.run(account);
    expect(adapter.files.uploads).toEqual([]);
    expect(await (await workspace.blob(attachment.id))?.text()).toBe("hello");
  });

  test("pulling metadata after an unconfirmed write does not authorize an upload", async () => {
    const { account, attachment } = await attached();
    adapter.confirm = false;
    await sync.run(account);
    adapter.run = async () => ({
      state: {},
      remote: {},
      meta: [{ id: syncKey(account, "attachments", attachment.id), seq: 2 }],
      done: [],
      warnings: [],
    });
    await sync.run(account);
    expect(adapter.files.uploads).toEqual([]);
    expect(await (await workspace.blob(attachment.id))?.text()).toBe("hello");
  });

  test("uploads the file again when a deleted attachment comes back", async () => {
    const { account, attachment } = await attached();
    await sync.run(account);
    await workspace.deleteAttachment(attachment.id);
    await sync.run(account);
    await workspace.undo();
    await sync.run(account);
    expect(adapter.files.uploads).toEqual([attachment.id, attachment.id]);
  });

  test("tries again later while the server lacks the record", async () => {
    const { account, attachment } = await attached();
    adapter.files.known = false;
    await sync.run(account);
    expect(adapter.files.uploads).toEqual([]);
    adapter.files.known = true;
    await sync.run(account);
    expect(adapter.files.uploads).toEqual([attachment.id]);
  });

  test("a refused upload is a warning, not a failed sync", async () => {
    const { account } = await attached();
    adapter.files.failure = new SyncError("Your storage is full.", "error");
    await sync.run(account);
    const status = sync.getState().status[account];
    expect(status?.status).toBe("synced");
    expect(status?.message).toContain("a.txt was not uploaded: Your storage is full.");
  });

  test("a file whose record synced still counts as unsent when its upload fails", async () => {
    const { account, attachment } = await attached();
    adapter.files.known = false;
    await sync.run(account);
    expect(sync.pending(account)).toBe(0);
    await expect(sync.removeAccount(account, false)).rejects.toMatchObject({ count: 1 });
    expect(await (await workspace.blob(attachment.id))?.text()).toBe("hello");

    await sync.removeAccount(account, true);
    expect(await (await workspace.blob(attachment.id))?.text()).toBe("hello");
  });

  test("downloads a missing file on demand and keeps it", async () => {
    const { account, attachment } = await attached();
    await sync.run(account);
    await store.deleteBlobs([attachment.id]);
    const bytes = await sync.download(attachment.id);
    expect(await bytes?.text()).toBe("hello");
    expect(await (await workspace.blob(attachment.id))?.text()).toBe("hello");
    expect(await sync.download("unknown")).toBeUndefined();
  });

  test("can fetch a preview without writing an attachment to device storage", async () => {
    const { account, attachment } = await attached();
    await sync.run(account);
    await store.deleteBlobs([attachment.id]);
    const bytes = await sync.download(attachment.id, { cache: false });
    expect(await bytes?.text()).toBe("hello");
    expect(await workspace.blob(attachment.id)).toBeUndefined();
  });

  test("the outbox carries attachment records to the task's account", async () => {
    const { account, attachment } = await attached();
    const outbox = (await store.loadDevice()).outbox.map((entry) => entry.id);
    expect(outbox).toContain(syncKey(account, "attachments", attachment.id));
  });

  test("tells where a project's files are kept", async () => {
    const { account } = await attached();
    const { projects } = workspace.getState();
    const work = projects.find((project) => project.account === account);
    const accounts = sync.getState().accounts;
    expect(storage(work?.id ?? "", projects, accounts)).toBe("server");
    expect(storage("inbox", projects, accounts)).toBe("local");
    const caldav = [{ ...ACCOUNT, id: account, kind: "caldav" as const }];
    expect(storage(work?.id ?? "", projects, caldav)).toBe("device");
  });
});
