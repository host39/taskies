// End-to-end encryption through the engine and the Taskies adapter against an in-memory server
// that follows the sync rules of `docs/sync.md` and the keyring rule of `docs/e2ee.md`.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { createProject } from "@taskies/wasm";
import { isEnvelope, type Keyring, sealFile, sealRecord } from "@taskies/wasm/crypto";
import { MemoryStore } from "@web/store/memory";
import { keyId, Sync } from "@web/sync/engine";
import { readState, TaskiesAdapter } from "@web/sync/taskies";
import { loadTestCrypto, loadTestDomain } from "@web/testing/domain";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
});

type Stored = { kind: string; id: string; data: unknown; seq: number; updatedAt: number };
type Push = { kind: string; id: string; data: unknown; updatedAt: number; base: number | null };

/** The Taskies API for one user, in memory. */
class Server {
  records = new Map<string, Stored>();
  files = new Map<string, Uint8Array>();
  seq = 0;
  pushes: Push[] = [];

  get enabled(): boolean {
    return (this.records.get("keyring|keyring")?.data as Keyring | undefined)?.enabled === true;
  }

  record(kind: string, id: string): Stored | undefined {
    return this.records.get(`${kind}|${id}`);
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/sync") return this.sync(JSON.parse(String(init.body)));
    const id = decodeURIComponent(path.split("/").pop() ?? "");
    if (init.method === "PUT") {
      if (!this.record("attachments", id)?.data) return new Response("{}", { status: 404 });
      this.files.set(id, new Uint8Array(init.body as ArrayBuffer));
      return new Response("{}", { status: 200 });
    }
    const bytes = this.files.get(id);
    return bytes ? new Response(bytes.slice()) : new Response("{}", { status: 404 });
  };

  private sync(body: { cursor?: number; push?: Push[] }): Response {
    const push = [...(body.push ?? [])].sort(
      (a, b) => Number(b.kind === "keyring") - Number(a.kind === "keyring")
    );
    this.pushes.push(...push);
    const accepted: { kind: string; id: string; seq: number }[] = [];
    const rejected: unknown[] = [];
    for (const change of push) {
      if (
        change.kind !== "keyring" &&
        change.data !== null &&
        isEnvelope(change.data) !== this.enabled
      ) {
        rejected.push({ kind: change.kind, id: change.id, reason: "invalid", message: "form" });
        continue;
      }
      const current = this.record(change.kind, change.id);
      if (current && change.base !== current.seq && change.updatedAt <= current.updatedAt) {
        rejected.push({ kind: change.kind, id: change.id, reason: "conflict", current });
        continue;
      }
      const seq = ++this.seq;
      this.records.set(`${change.kind}|${change.id}`, { ...change, seq });
      accepted.push({ kind: change.kind, id: change.id, seq });
    }
    const skip = new Set(accepted.map((row) => row.seq));
    const cursor = body.cursor ?? 0;
    const pull = [...this.records.values()]
      .filter((row) => row.seq > cursor && !skip.has(row.seq))
      .sort((a, b) => a.seq - b.seq);
    const top = Math.max(cursor, ...accepted.map((row) => row.seq), ...pull.map((row) => row.seq));
    return Response.json({ cursor: top, accepted, rejected, pull, more: false });
  }
}

const PASSPHRASE = "correct horse battery";

/** A device: its own store, workspace and engine, one Taskies account on `server`. */
async function device(server: Server) {
  const store = new MemoryStore();
  let clock = 10_000;
  let next = 0;
  const workspace = await Workspace.open(
    store,
    () => clock++,
    () => `id-${Math.random().toString(36).slice(2)}-${++next}`
  );
  const sync = await Sync.open(
    workspace,
    store,
    { taskies: new TaskiesAdapter(server.fetch) },
    {
      now: () => clock++,
      id: () => `acc-${++next}`,
    }
  );
  const account = await sync.addAccount(
    { kind: "taskies", name: "Server", url: "https://tasks.example.com", order: 0 },
    "token"
  );
  await workspace.setHomeAccount(account.id);
  // Every device shares one synced project, so tasks reach the server.
  await workspace.applyRemote(
    {
      projects: {
        put: [{ ...createProject({ name: "Shared", order: 1 }, "shared", 1), account: account.id }],
      },
    },
    {}
  );
  return { store, workspace, sync, id: account.id };
}

type Device = Awaited<ReturnType<typeof device>>;

async function enable(phone: Device): Promise<string> {
  const created = await phone.sync.prepareEncryption(phone.id, PASSPHRASE);
  await phone.sync.enableEncryption(phone.id, created);
  return created.recovery;
}

function contents(server: Server): Stored[] {
  return [...server.records.values()].filter((row) => row.kind !== "keyring" && row.data !== null);
}

describe("end-to-end encryption", () => {
  test("turning it on rewrites every record encrypted, and a new device must unlock", async () => {
    const server = new Server();
    const laptop = await device(server);
    const project = await laptop.workspace.addProject({ name: "Secret plans", account: laptop.id });
    await laptop.workspace.addTask({ title: "Buy a boat", projectId: project.id });
    await laptop.sync.run(laptop.id);
    expect(contents(server).some((row) => JSON.stringify(row.data).includes("Buy a boat"))).toBe(
      true
    );

    const recovery = await enable(laptop);
    expect(recovery.split("-")).toHaveLength(11);
    expect(server.enabled).toBe(true);
    expect(contents(server).length).toBeGreaterThan(1);
    expect(contents(server).every((row) => isEnvelope(row.data))).toBe(true);
    expect(JSON.stringify([...server.records.values()])).not.toContain("Buy a boat");
    expect(laptop.sync.encryption(laptop.id)).toEqual({ enabled: true, unlocked: true });
    expect(laptop.sync.getState().status[laptop.id]?.status).toBe("synced");
    expect(readState(laptop.sync.account(laptop.id)?.state).rewrite).toBeUndefined();

    // Edits after that go out encrypted.
    await laptop.workspace.addTask({ title: "Paint it", projectId: project.id });
    await laptop.sync.run(laptop.id);
    expect(contents(server).every((row) => isEnvelope(row.data))).toBe(true);

    const phone = await device(server);
    expect(phone.sync.getState().status[phone.id]?.status).toBe("locked");
    expect(phone.workspace.snapshot().tasks.some((task) => task.title === "Buy a boat")).toBe(
      false
    );

    // A locked device never pushes plaintext, and does not push at all.
    server.pushes = [];
    await phone.workspace.addTask({ title: "Local while locked", projectId: "shared" });
    await phone.workspace.addLabel("phone");
    await phone.sync.run(phone.id);
    expect(server.pushes).toEqual([]);
    expect(phone.sync.getState().status[phone.id]?.status).toBe("locked");

    await expect(phone.sync.unlock(phone.id, "wrong passphrase!")).rejects.toThrow(
      "The encryption passphrase is wrong."
    );
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(phone.sync.getState().status[phone.id]?.status).toBe("synced");
    const titles = phone.workspace.snapshot().tasks.map((task) => task.title);
    expect(titles).toContain("Buy a boat");
    expect(titles).toContain("Paint it");
    expect(phone.workspace.snapshot().projects.find((row) => row.id === project.id)?.name).toBe(
      "Secret plans"
    );
    // What the phone made while locked went out encrypted after the unlock.
    expect(contents(server).every((row) => isEnvelope(row.data))).toBe(true);
    expect(server.record("labels", phone.workspace.snapshot().labels[0]?.id ?? "")).toBeDefined();
  });

  test("turning it off rewrites every record in plaintext, and other devices follow", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Water plants", projectId: "shared" });
    await laptop.workspace.addLabel("home");
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);

    await laptop.sync.disableEncryption(laptop.id);
    expect(server.enabled).toBe(false);
    expect(contents(server).length).toBeGreaterThan(0);
    expect(contents(server).some((row) => isEnvelope(row.data))).toBe(false);
    expect(laptop.sync.encryption(laptop.id).enabled).toBe(false);

    // The phone checks the seal of the "off" keyring with its key and goes on in plaintext.
    await phone.sync.run(phone.id);
    expect(phone.sync.getState().status[phone.id]?.status).toBe("synced");
    expect(phone.sync.encryption(phone.id).enabled).toBe(false);
    await phone.workspace.addLabel("after");
    await phone.sync.run(phone.id);
    expect(contents(server).some((row) => isEnvelope(row.data))).toBe(false);
  });

  test("a locked device follows when encryption is turned off elsewhere", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Shared later", projectId: "shared" });
    await enable(laptop);
    const phone = await device(server);
    expect(phone.sync.getState().status[phone.id]?.status).toBe("locked");
    await laptop.sync.disableEncryption(laptop.id);
    await phone.sync.run(phone.id);
    expect(phone.sync.getState().status[phone.id]?.status).toBe("synced");
    expect(phone.workspace.snapshot().tasks.map((task) => task.title)).toContain("Shared later");
  });

  test("a forged keyring stops sync instead of downgrading to plaintext", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Private", projectId: "shared" });
    await enable(laptop);
    const real = server.record("keyring", "keyring");
    if (!real) throw new Error("no keyring");
    const keyring = real.data as Keyring;
    const forged: Keyring = {
      id: keyring.id,
      v: 1,
      enabled: false,
      kid: keyring.kid,
      seal: keyring.seal,
      updatedAt: keyring.updatedAt + 1,
    };
    server.records.set("keyring|keyring", { ...real, data: forged, seq: ++server.seq });

    server.pushes = [];
    await laptop.workspace.addTask({ title: "Must stay secret", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    const status = laptop.sync.getState().status[laptop.id];
    expect(status?.status).toBe("error");
    expect(status?.message).toContain("does not match this device's key");
    expect(JSON.stringify(server.pushes)).not.toContain("Must stay secret");
    expect(laptop.sync.encryption(laptop.id).enabled).toBe(true);
  });

  test("a keyring whose enabled flag is not a boolean stops sync", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const real = server.record("keyring", "keyring");
    if (!real) throw new Error("no keyring");
    const keyring = real.data as Keyring;
    // Truthy for some checks, not `true` for others: it must not read as "off".
    const forged = { ...keyring, enabled: 1, kid: "AAAAAAAAAAAAAAAAAAAAAA" };
    server.records.set("keyring|keyring", { ...real, data: forged, seq: ++server.seq });
    server.pushes = [];
    await laptop.workspace.addTask({ title: "Must stay secret", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(laptop.sync.getState().status[laptop.id]?.status).toBe("error");
    expect(JSON.stringify(server.pushes)).not.toContain("Must stay secret");
    expect(laptop.sync.encryption(laptop.id)).toEqual({ enabled: true, unlocked: true });
  });

  test("plaintext the server slips in below the cursor is ignored", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    await laptop.sync.run(laptop.id);
    const keyringSeq = server.record("keyring", "keyring")?.seq ?? 0;
    // A record the device never pushed, with a seq the device has already pulled past.
    server.records.set("labels|planted", {
      kind: "labels",
      id: "planted",
      data: { id: "planted", name: "Planted", order: 0, updatedAt: 1 },
      seq: keyringSeq,
      updatedAt: 1,
    });
    // An honest server never sends what is at or below the cursor; this one does.
    const honest = server.fetch;
    server.fetch = async (url, init = {}) => {
      const response = await honest(url, init);
      if (!url.endsWith("/sync")) return response;
      const body = await response.json();
      body.pull.unshift(server.record("labels", "planted"));
      return Response.json(body);
    };
    const adapter = new TaskiesAdapter((url, init) => server.fetch(String(url), init));
    const account = laptop.sync.account(laptop.id);
    if (!account) throw new Error("no account");
    const output = await adapter.run({
      account,
      secret: "token",
      key: JSON.parse(
        (await laptop.store.loadDevice()).secrets.find((row) => row.id === keyId(laptop.id))
          ?.secret ?? "{}"
      ),
      changes: [],
      meta: new Map(),
      snapshot: laptop.workspace.snapshot(),
      now: 1,
    });
    expect(JSON.stringify(output.remote)).not.toContain("Planted");
    expect(output.warnings.join(" ")).toContain("unencrypted labels record was ignored");
  });

  test("an older keyring of the same key is ignored, not adopted", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const old = server.record("keyring", "keyring");
    if (!old) throw new Error("no keyring");
    await laptop.sync.changePassphrase(laptop.id, "a brand new passphrase");
    const current = readState(laptop.sync.account(laptop.id)?.state).keyring;
    // The server serves the keyring from before the change again, as if it were new.
    server.records.set("keyring|keyring", { ...old, seq: ++server.seq });
    await laptop.sync.run(laptop.id);
    expect(laptop.sync.getState().status[laptop.id]?.status).toBe("synced");
    expect(readState(laptop.sync.account(laptop.id)?.state).keyring).toEqual(current);
  });

  test("a record of a key this device does not know is skipped, not a lock", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const stray = sealRecord("Q".repeat(43), "BBBBBBBBBBBBBBBBBBBBBA", "labels", "stray", {
      id: "stray",
      name: "Stray",
      order: 0,
      updatedAt: 1,
    });
    server.records.set("labels|stray", {
      kind: "labels",
      id: "stray",
      data: stray,
      seq: ++server.seq,
      updatedAt: 1,
    });
    await laptop.workspace.addLabel("after");
    await laptop.sync.run(laptop.id);
    expect(laptop.sync.getState().status[laptop.id]?.status).toBe("synced");
    expect(server.record("labels", laptop.workspace.snapshot().labels[0]?.id ?? "")).toBeDefined();
  });

  test("a decrypted file must match its attachment's SHA-256", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const task = await laptop.workspace.addTask({ title: "With a file", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "notes.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("the real contents").buffer,
    });
    await laptop.sync.run(laptop.id);
    const key = JSON.parse(
      (await laptop.store.loadDevice()).secrets.find((row) => row.id === keyId(laptop.id))
        ?.secret ?? "{}"
    ) as { kid: string; key: string };
    const other = new TextEncoder().encode("other contents!!!");
    server.files.set(attachment.id, sealFile(key.key, key.kid, attachment.id, other));
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await expect(phone.sync.download(attachment.id)).rejects.toThrow("does not match");
  });

  test("changing the passphrase rewraps the key; the recovery key sets a new one", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Rewrapped", projectId: "shared" });
    const recovery = await enable(laptop);
    await laptop.sync.changePassphrase(laptop.id, "a brand new passphrase");
    const kid = (server.record("keyring", "keyring")?.data as Keyring | undefined)?.kid;

    const tablet = await device(server);
    await expect(tablet.sync.unlock(tablet.id, PASSPHRASE)).rejects.toThrow();
    await tablet.sync.unlock(tablet.id, "a brand new passphrase");
    expect(tablet.workspace.snapshot().tasks.map((task) => task.title)).toContain("Rewrapped");

    const phone = await device(server);
    await phone.sync.recover(phone.id, recovery.toLowerCase(), "the passphrase after loss");
    expect(phone.workspace.snapshot().tasks.map((task) => task.title)).toContain("Rewrapped");
    expect((server.record("keyring", "keyring")?.data as Keyring | undefined)?.kid).toBe(kid);
    // The laptop keeps its key: same key id, the new keyring verifies.
    await laptop.sync.run(laptop.id);
    expect(laptop.sync.getState().status[laptop.id]?.status).toBe("synced");
  });

  test("attachment files are encrypted before upload and decrypted after download", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const task = await laptop.workspace.addTask({ title: "With a file", projectId: "shared" });
    const bytes = new TextEncoder().encode("the file's secret contents").buffer;
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "notes.txt",
      type: "text/plain",
      bytes,
    });
    await laptop.sync.run(laptop.id);
    const stored = server.files.get(attachment.id);
    expect(stored?.length).toBe(bytes.byteLength + 44);
    expect(new TextDecoder().decode(stored)).not.toContain("secret contents");
    const record = server.record("attachments", attachment.id)?.data as { size?: number };
    expect(record.size).toBe(bytes.byteLength + 44);

    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    const downloaded = await phone.sync.download(attachment.id);
    expect(new TextDecoder().decode(downloaded)).toBe("the file's secret contents");
  });

  test("files uploaded before encryption are rewritten when it is turned on", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Old file", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "old.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("plain old bytes").buffer,
    });
    await laptop.sync.run(laptop.id);
    expect(new TextDecoder().decode(server.files.get(attachment.id))).toBe("plain old bytes");
    await enable(laptop);
    expect(new TextDecoder().decode(server.files.get(attachment.id))).not.toContain("plain");
    await laptop.sync.disableEncryption(laptop.id);
    expect(new TextDecoder().decode(server.files.get(attachment.id))).toBe("plain old bytes");
  });
});

describe("switching rules", () => {
  test("encryption is refused while a CalDAV account exists, and CalDAV while it is on", async () => {
    const server = new Server();
    const laptop = await device(server);
    const caldav = await laptop.sync.addAccount(
      {
        kind: "caldav",
        name: "Nextcloud",
        url: "https://dav.example.com",
        username: "me",
        order: 1,
      },
      "secret"
    );
    await expect(laptop.sync.prepareEncryption(laptop.id, PASSPHRASE)).rejects.toThrow(
      "Remove the CalDAV account Nextcloud first"
    );
    await laptop.sync.removeAccount(caldav.id, true);
    await enable(laptop);
    await expect(
      laptop.sync.addAccount(
        {
          kind: "caldav",
          name: "Nextcloud",
          url: "https://dav.example.com",
          username: "me",
          order: 1,
        },
        "secret"
      )
    ).rejects.toThrow("End-to-end encryption is on for Server");
  });

  test("a device that missed it cannot turn encryption on a second time", async () => {
    const server = new Server();
    const laptop = await device(server);
    const phone = await device(server);
    await enable(laptop);
    const kid = (server.record("keyring", "keyring")?.data as Keyring | undefined)?.kid;
    await expect(phone.sync.prepareEncryption(phone.id, PASSPHRASE)).rejects.toThrow(
      "already on for this account"
    );
    expect((server.record("keyring", "keyring")?.data as Keyring | undefined)?.kid).toBe(kid);
    expect(phone.sync.getState().status[phone.id]?.status).toBe("locked");
  });

  test("removing the account forgets its key", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    expect((await laptop.store.loadDevice()).secrets.map((row) => row.id)).toContain(
      keyId(laptop.id)
    );
    await laptop.sync.removeAccount(laptop.id, true);
    expect((await laptop.store.loadDevice()).secrets).toEqual([]);
  });
});
