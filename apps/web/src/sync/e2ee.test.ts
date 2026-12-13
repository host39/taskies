// End-to-end encryption through the engine and the Taskies adapter against an in-memory server
// that follows the sync rules of `docs/sync.md`, and the key vault rules of `docs/e2ee.md`.

import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { createProject } from "@taskies/wasm";
import {
  createVault,
  isEnvelope,
  type Keyring,
  keyringOff,
  type NewVault,
  sealFile,
  sealRecord,
  type VaultChange,
  type VaultDisable,
  type VaultHeader,
  type VaultSlot,
} from "@taskies/wasm/crypto";
import { MemoryStore } from "@web/store/memory";
import { keyId, ONLY_PASSWORD, Sync } from "@web/sync/engine";
import { readState, TaskiesAdapter } from "@web/sync/taskies";
import { type FakeBrowser, FakeKey, fakeBrowser } from "@web/testing/authenticator";
import { loadTestCrypto, loadTestDomain } from "@web/testing/domain";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
});

type Stored = { kind: string; id: string; data: unknown; seq: number; updatedAt: number };
type Push = { kind: string; id: string; data: unknown; updatedAt: number; base: number | null };

function refusal(status: number, code: string): Response {
  return Response.json({ error: code, code }, { status });
}

/** base64url without padding of SHA-256, as rsauth's verifier holds it. */
async function digest(text: string): Promise<string> {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(
    atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")),
    (char) => char.charCodeAt(0)
  );
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return btoa(String.fromCharCode(...hash))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The Taskies API for one user, in memory, with rsauth's key vault. */
class Server {
  records = new Map<string, Stored>();
  files = new Map<string, Uint8Array>();
  seq = 0;
  pushes: Push[] = [];
  vault: VaultHeader | undefined;
  /** The epoch of the last disabled vault: a new one starts above it, as rsauth keeps it. */
  retired = 0;
  /** The sign-in is too old to create a vault (`REAUTH_REQUIRED`). */
  reauth = false;
  /** Another device changes the vault before each change (`VAULT_CONFLICT`). */
  conflict = false;
  /** Every text request body, so tests can check that no secret left the device. */
  sent: string[] = [];

  get enabled(): boolean {
    return this.vault !== undefined;
  }

  record(kind: string, id: string): Stored | undefined {
    return this.records.get(`${kind}|${id}`);
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(url).pathname;
    if (typeof init.body === "string") this.sent.push(init.body);
    if (path.startsWith("/api/auth/vault")) return this.keys(path, init);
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

  /** `/api/auth/vault`: the slot rules, the epoch and the proof, as rsauth checks them. */
  private async keys(path: string, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET";
    const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/api/auth/vault" && method === "GET") {
      return this.vault ? Response.json({ data: this.vault }) : refusal(404, "VAULT_MISSING");
    }
    if (path === "/api/auth/vault/next" && method === "GET") {
      const epoch = Math.max(this.vault?.epoch ?? 0, this.retired) + 1;
      return Response.json({ data: { epoch } });
    }
    if (path === "/api/auth/vault" && method === "POST") {
      if (this.reauth) return refusal(401, "REAUTH_REQUIRED");
      if (this.vault) return refusal(409, "VAULT_EXISTS");
      const created = body as NewVault;
      const epoch = created.epoch ?? 1;
      if (created.epoch !== undefined && epoch <= this.retired) {
        return refusal(409, "VAULT_CONFLICT");
      }
      const slots = created.slots.map((slot) => ({ ...slot, lastUsedAt: null }));
      this.vault = { ...created, epoch, slots };
      return Response.json({ data: this.vault }, { status: 201 });
    }
    const vault = this.vault;
    if (!vault) return refusal(404, "VAULT_MISSING");
    if (path.endsWith("/used")) {
      const id = path.split("/").at(-2);
      vault.slots = vault.slots.map((slot) =>
        slot.id === id ? { ...slot, lastUsedAt: new Date(1_800_000_000_000).toISOString() } : slot
      );
      return new Response(null, { status: 204 });
    }
    const request = body as VaultDisable;
    if ((await digest(request.proof)) !== vault.verifier) return refusal(403, "PROOF_INVALID");
    if (this.conflict || request.epoch !== vault.epoch) return refusal(409, "VAULT_CONFLICT");
    if (path === "/api/auth/vault/disable") {
      this.retired = Math.max(this.retired, vault.epoch);
      this.vault = undefined;
      return new Response(null, { status: 204 });
    }
    const change = body as VaultChange;
    const stored = (slot: VaultSlot) => ({ ...slot, lastUsedAt: null });
    const slots = vault.slots
      .filter((slot) => !change.remove.includes(slot.id))
      .map((slot) => {
        const next = change.replace.find((other) => other.id === slot.id);
        return next ? { ...next, lastUsedAt: slot.lastUsedAt } : slot;
      })
      .concat(change.add.map(stored));
    if (!slots.length) return refusal(422, "LAST_SLOT");
    slots.sort((a, b) => (a.id < b.id ? -1 : 1));
    this.vault = { ...vault, epoch: vault.epoch + 1, seal: change.seal, slots };
    return Response.json({ data: this.vault });
  }

  private sync(body: { cursor?: number; push?: Push[] }): Response {
    const push = body.push ?? [];
    this.pushes.push(...push);
    const accepted: { kind: string; id: string; seq: number }[] = [];
    const rejected: unknown[] = [];
    for (const change of push) {
      // The keyring is never deleted.
      if (change.kind === "keyring" && change.data === null) {
        rejected.push({ kind: change.kind, id: change.id, reason: "invalid", message: "keyring" });
        continue;
      }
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

/** The "off" keyring of a key nobody here holds, sealed with it. */
function foreignOff(updatedAt: number): Keyring {
  return keyringOff(createVault("some other passphrase", 1).keys, updatedAt);
}

function titles(phone: Device): string[] {
  return phone.workspace.snapshot().tasks.map((task) => task.title);
}

function status(phone: Device): string | undefined {
  return phone.sync.getState().status[phone.id]?.status;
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
    expect(titles(phone)).toContain("Buy a boat");
    expect(titles(phone)).toContain("Paint it");
    // The vault holds a passphrase slot and a recovery key slot; the unlock was recorded.
    const slots = phone.sync.vault(phone.id)?.slots ?? [];
    expect(slots.map((slot) => slot.kind).sort()).toEqual(["passphrase", "recovery_key"]);
    expect(slots.find((slot) => slot.kind === "passphrase")?.lastUsedAt).toBeTruthy();
    expect(server.record("keyring", "keyring")).toBeUndefined();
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

    const kid = server.vault?.kid;
    await laptop.sync.disableEncryption(laptop.id);
    expect(server.vault).toBeUndefined();
    expect(server.enabled).toBe(false);
    // The keyring says off for the vault's key, so devices that hold it can tell.
    const off = server.record("keyring", "keyring")?.data as Keyring | undefined;
    expect(off).toMatchObject({ kid });
    expect(contents(server).length).toBeGreaterThan(0);
    expect(contents(server).some((row) => isEnvelope(row.data))).toBe(false);
    expect(laptop.sync.encryption(laptop.id).enabled).toBe(false);

    // No vault: the phone checks the seal of the "off" keyring with its key, then goes on in
    // plaintext.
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

  test("plaintext the server slips in below the cursor is ignored", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    await laptop.sync.run(laptop.id);
    // A record the device never pushed, with a seq the device has already pulled past.
    server.records.set("labels|planted", {
      kind: "labels",
      id: "planted",
      data: { id: "planted", name: "Planted", order: 0, updatedAt: 1 },
      seq: server.seq,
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

  // Five passphrase stretches (Argon2id, about a second each on a CI runner): more than the
  // default 5 s.
  test("changing the passphrase rewraps the key; the recovery key sets a new one", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Rewrapped", projectId: "shared" });
    const recovery = await enable(laptop);
    await laptop.sync.changePassphrase(laptop.id, "a brand new passphrase");
    const kid = server.vault?.kid;
    expect(server.vault?.epoch).toBe(2);

    const tablet = await device(server);
    await expect(tablet.sync.unlock(tablet.id, PASSPHRASE)).rejects.toThrow();
    await tablet.sync.unlock(tablet.id, "a brand new passphrase");
    expect(tablet.workspace.snapshot().tasks.map((task) => task.title)).toContain("Rewrapped");

    const phone = await device(server);
    await phone.sync.recover(phone.id, recovery.toLowerCase(), "the passphrase after loss");
    expect(phone.workspace.snapshot().tasks.map((task) => task.title)).toContain("Rewrapped");
    expect(server.vault?.kid).toBe(kid);
    // The laptop keeps its key: same key id, the changed vault verifies.
    await laptop.sync.run(laptop.id);
    expect(laptop.sync.getState().status[laptop.id]?.status).toBe("synced");
  }, 20_000);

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

describe("key vault", () => {
  test("a vault turned on again starts above the old epoch", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    expect(server.vault?.epoch).toBe(1);
    await laptop.sync.disableEncryption(laptop.id);
    expect(server.retired).toBe(1);
    await laptop.sync.run(laptop.id);
    await enable(laptop);
    expect(server.vault?.epoch).toBe(2);
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("synced");
  });

  test("a device that held the old key follows a new vault after the sealed off, and never an older epoch", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Across keys", projectId: "shared" });
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    const first = structuredClone(server.vault);
    await laptop.sync.disableEncryption(laptop.id);
    await enable(laptop);
    expect(server.vault?.epoch).toBe(2);
    expect(server.vault?.kid).not.toBe(first?.kid);
    // The keyring still says off for the phone's key: it follows the new vault, locked.
    await phone.sync.run(phone.id);
    expect(status(phone)).toBe("locked");
    expect(readState(phone.sync.account(phone.id)?.state)).toMatchObject({
      vault: server.vault?.kid,
      vaultEpoch: 2,
      released: first?.kid,
    });
    // The first vault again, whose seal the phone's key verifies: its epoch is below what the
    // phone saw for the account, so it is refused, though its key id is another.
    const current = server.vault;
    server.vault = first;
    await phone.sync.run(phone.id);
    expect(status(phone)).toBe("error");
    server.vault = current;
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(titles(phone)).toContain("Across keys");
  });

  test("turning it on needs a recent sign-in", async () => {
    const server = new Server();
    server.reauth = true;
    const laptop = await device(server);
    const prepared = await laptop.sync.prepareEncryption(laptop.id, PASSPHRASE);
    await expect(laptop.sync.enableEncryption(laptop.id, prepared)).rejects.toThrow(
      "Sign in to this account again to turn on encryption."
    );
    expect(server.vault).toBeUndefined();
    expect(laptop.sync.encryption(laptop.id).enabled).toBe(false);
  });

  test("the vault decides over the keyring", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    // A keyring that says off, under a key nobody has: it decides nothing while a vault exists.
    server.records.set("keyring|keyring", {
      kind: "keyring",
      id: "keyring",
      data: foreignOff(2),
      seq: ++server.seq,
      updatedAt: 2,
    });
    await laptop.workspace.addTask({ title: "Still secret", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("synced");
    expect(laptop.sync.encryption(laptop.id)).toEqual({ enabled: true, unlocked: true });
    expect(contents(server).every((row) => isEnvelope(row.data))).toBe(true);
    const phone = await device(server);
    expect(status(phone)).toBe("locked");
  });

  test("an older vault (a lower epoch) stops sync", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const first = structuredClone(server.vault);
    await laptop.sync.changePassphrase(laptop.id, "a brand new passphrase");
    server.vault = first;
    server.pushes = [];
    await laptop.workspace.addTask({ title: "Must stay secret", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(laptop.sync.getState().status[laptop.id]?.message).toContain("do not match");
    expect(server.pushes).toEqual([]);
  });

  test("a vault whose seal does not verify stops sync", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const vault = server.vault;
    if (!vault) throw new Error("no vault");
    // A slot of the server's own: it cannot seal it without the key.
    server.vault = { ...vault, slots: vault.slots.map((slot) => ({ ...slot, label: "Mine" })) };
    server.pushes = [];
    await laptop.workspace.addTask({ title: "Must stay secret", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(server.pushes).toEqual([]);
  });

  test("a hidden vault without a sealed off keyring stops sync", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Private", projectId: "shared" });
    await enable(laptop);
    const vault = server.vault;
    server.vault = undefined;
    server.pushes = [];
    await laptop.workspace.addTask({ title: "Must stay secret", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(JSON.stringify(server.pushes)).not.toContain("Must stay secret");

    // An "off" keyring the server made up does not do either.
    server.records.set("keyring|keyring", {
      kind: "keyring",
      id: "keyring",
      data: { ...foreignOff(2), kid: vault?.kid },
      seq: ++server.seq,
      updatedAt: 2,
    });
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(JSON.stringify(server.pushes)).not.toContain("Must stay secret");
    expect(laptop.sync.encryption(laptop.id)).toEqual({ enabled: true, unlocked: true });
  });

  test("a new recovery key replaces the old one; the last way to unlock stays", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Recoverable", projectId: "shared" });
    const first = await enable(laptop);
    const old = laptop.sync
      .vault(laptop.id)
      ?.slots.filter((slot) => slot.kind === "recovery_key")
      .map((slot) => slot.id);
    const second = await laptop.sync.newRecoveryKey(laptop.id, old ?? []);
    expect(second).not.toBe(first);
    expect(server.vault?.slots).toHaveLength(2);

    const phone = await device(server);
    await expect(phone.sync.recover(phone.id, first, "the passphrase after loss")).rejects.toThrow(
      "The recovery key is wrong."
    );
    await phone.sync.recover(phone.id, second, "the passphrase after loss");
    expect(titles(phone)).toContain("Recoverable");

    const recovery = server.vault?.slots.find((slot) => slot.kind === "recovery_key");
    await laptop.sync.removeSlot(laptop.id, recovery?.id ?? "");
    expect(laptop.sync.vault(laptop.id)?.slots.map((slot) => slot.kind)).toEqual(["passphrase"]);
    const passphrase = server.vault?.slots[0]?.id ?? "";
    await expect(laptop.sync.removeSlot(laptop.id, passphrase)).rejects.toThrow(
      "The last way to unlock cannot be removed."
    );
    expect(status(laptop)).toBe("synced");
  });

  test("a change another device made first asks to try again", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    server.conflict = true;
    await expect(laptop.sync.changePassphrase(laptop.id, "a brand new passphrase")).rejects.toThrow(
      "Another device changed this account's encryption keys. Try again."
    );
    server.conflict = false;
    await laptop.sync.changePassphrase(laptop.id, "a brand new passphrase");
    expect(server.vault?.epoch).toBe(2);
  });
});

describe("security keys", () => {
  let browser: FakeBrowser | undefined;
  afterEach(() => browser?.restore());

  /** Every request body the server got, as text: none may hold a PRF output. */
  function bodies(server: Server): string {
    return [JSON.stringify(server.vault), ...server.sent].join("\n");
  }

  test("a key added on one device unlocks another with one touch", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Under lock and key", projectId: "shared" });
    await enable(laptop);
    const blue = new FakeKey("blue");
    browser = fakeBrowser(blue);
    await laptop.sync.addKey(laptop.id, "  Blue key ");
    const slot = server.vault?.slots.find((entry) => entry.kind === "security_key");
    expect(slot).toMatchObject({ label: "Blue key", rpId: "tasks.example.com" });
    expect(slot?.credentialId).toBe(blue.id);
    // A creation and a confirming assertion; the output never reached the server.
    expect(browser.calls.map((call) => call.kind)).toEqual(["create", "get"]);
    expect(bodies(server)).not.toContain(blue.output(slot?.prfSalt ?? ""));
    expect(status(laptop)).toBe("synced");

    const phone = await device(server);
    expect(status(phone)).toBe("locked");
    // The locked device knows the vault's slots, for the unlock screen.
    expect(phone.sync.vault(phone.id)?.slots.some((entry) => entry.kind === "security_key")).toBe(
      true
    );
    await phone.sync.unlockKey(phone.id);
    expect(status(phone)).toBe("synced");
    expect(titles(phone)).toContain("Under lock and key");
    expect(server.vault?.slots.find((entry) => entry.id === slot?.id)?.lastUsedAt).toBeTruthy();
  });

  test("an older vault than this device saw does not unlock with a key", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    browser = fakeBrowser(new FakeKey("blue"));
    await laptop.sync.addKey(laptop.id, "Blue");
    const older = structuredClone(server.vault);
    await laptop.sync.changePassphrase(laptop.id, "a brand new passphrase");
    server.vault = older;
    await expect(laptop.sync.unlockKey(laptop.id)).rejects.toThrow();
    // Refused before the slot was marked as used.
    expect(server.vault?.slots.every((slot) => !slot.lastUsedAt)).toBe(true);
  });

  test("keys and the passphrase can be swapped; only the last way to unlock stays", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Kept through swaps", projectId: "shared" });
    await enable(laptop);
    browser = fakeBrowser(new FakeKey("blue"));
    await laptop.sync.addKey(laptop.id, "Blue");
    const kid = server.vault?.kid;
    const without = (kind: string) =>
      (server.vault?.slots ?? []).filter((slot) => slot.kind !== kind).map((slot) => slot.id);
    const only = (kind: string) =>
      (server.vault?.slots ?? []).filter((slot) => slot.kind === kind).map((slot) => slot.id);

    // Drop the passphrase and the recovery key: the key alone unlocks.
    for (const slot of [...only("passphrase"), ...only("recovery_key")]) {
      await laptop.sync.removeSlot(laptop.id, slot);
    }
    expect(server.vault?.slots.map((slot) => slot.kind)).toEqual(["security_key"]);
    await expect(laptop.sync.removeSlot(laptop.id, only("security_key")[0] ?? "")).rejects.toThrow(
      "The last way to unlock cannot be removed."
    );

    // A new key replaces the old one; the vault key, and so the data, stays the same.
    browser.key = new FakeKey("green");
    await laptop.sync.addKey(laptop.id, "Green");
    const blue = server.vault?.slots.find((slot) => slot.label === "Blue");
    await laptop.sync.removeSlot(laptop.id, blue?.id ?? "");
    expect(server.vault?.slots.map((slot) => slot.label)).toEqual(["Green"]);
    expect(server.vault?.kid).toBe(kid);
    const phone = await device(server);
    await phone.sync.unlockKey(phone.id);
    expect(titles(phone)).toContain("Kept through swaps");

    // A passphrase can be added back, then the key removed.
    await laptop.sync.changePassphrase(laptop.id, "a passphrase added later");
    for (const slot of without("passphrase")) await laptop.sync.removeSlot(laptop.id, slot);
    expect(server.vault?.slots.map((slot) => slot.kind)).toEqual(["passphrase"]);
    const tablet = await device(server);
    await tablet.sync.unlock(tablet.id, "a passphrase added later");
    expect(titles(tablet)).toContain("Kept through swaps");
    expect(status(laptop)).toBe("synced");
  });

  test("browsers without the JSON helpers get binary options", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    browser = fakeBrowser(new FakeKey("green"), { parse: false });
    await laptop.sync.addKey(laptop.id, "Green");
    const phone = await device(server);
    await phone.sync.unlockKey(phone.id);
    expect(status(phone)).toBe("synced");
    expect(browser.calls.at(-1)?.options.extensions?.prf?.evalByCredential).toBeDefined();
  });

  test("the wrong key does not unlock", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const blue = new FakeKey("blue");
    browser = fakeBrowser(blue);
    await laptop.sync.addKey(laptop.id, "Blue");
    const phone = await device(server);
    browser.key = new FakeKey("red");
    await expect(phone.sync.unlockKey(phone.id)).rejects.toThrow(
      "That key is not set up for this account here."
    );
    // The same credential id with another secret (a different key claiming it).
    const forged = new FakeKey("forged");
    Object.defineProperty(forged, "id", { value: blue.id });
    browser.key = forged;
    await expect(phone.sync.unlockKey(phone.id)).rejects.toThrow(
      "That key does not unlock this account."
    );
    expect(status(phone)).toBe("locked");
  });

  test("a key without PRF is refused and nothing is saved", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    browser = fakeBrowser(new FakeKey("plain", false));
    await expect(laptop.sync.addKey(laptop.id, "Plain")).rejects.toThrow(
      "This key can't unlock encryption. Try another key or a passkey."
    );
    // Refused after the first touch, before a second one.
    expect(browser.calls.map((call) => call.kind)).toEqual(["create"]);
    expect(server.vault?.slots.map((slot) => slot.kind).sort()).toEqual([
      "passphrase",
      "recovery_key",
    ]);
  });

  test("a cancelled prompt says so and changes nothing", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    browser = fakeBrowser(new FakeKey("blue"));
    browser.fail = "NotAllowedError";
    await expect(laptop.sync.addKey(laptop.id, "Blue")).rejects.toThrow("Cancelled");
    expect(server.vault?.epoch).toBe(1);
    browser.fail = undefined;
    await laptop.sync.addKey(laptop.id, "Blue");
    const phone = await device(server);
    browser.fail = "NotAllowedError";
    await expect(phone.sync.unlockKey(phone.id)).rejects.toThrow("Cancelled");
    expect(status(phone)).toBe("locked");
  });

  test("a key can be removed like any other way to unlock", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    browser = fakeBrowser(new FakeKey("blue"));
    await laptop.sync.addKey(laptop.id, "Blue");
    const slot = server.vault?.slots.find((entry) => entry.kind === "security_key");
    await laptop.sync.removeSlot(laptop.id, slot?.id ?? "");
    expect(server.vault?.slots.some((entry) => entry.kind === "security_key")).toBe(false);
    const phone = await device(server);
    await expect(phone.sync.unlockKey(phone.id)).rejects.toThrow(
      "That key is not set up for this account here."
    );
  });
});

// The sign-in password as a way to unlock (rsauth ADR-016): any 64 bytes stand in for the export
// key an OPAQUE sign-in or new password gives the device.
describe("password slot", () => {
  const exportKey = (fill: number) => new Uint8Array(64).fill(fill);
  const zeroed = (key: Uint8Array) => key.every((byte) => byte === 0);
  const encoded = (fill: number) => Buffer.from(exportKey(fill)).toString("base64url");
  const passwordSlot = (server: Server) =>
    server.vault?.slots.find((slot) => slot.kind === "password");

  /** A laptop with encryption on and its password as a way to unlock. */
  async function withPassword(server: Server, fill: number): Promise<Device> {
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Behind the password", projectId: "shared" });
    await enable(laptop);
    const key = exportKey(fill);
    await laptop.sync.addPassword(laptop.id, key);
    expect(zeroed(key)).toBe(true);
    return laptop;
  }

  test("a sign-in's export key unlocks a new device without a prompt", async () => {
    const server = new Server();
    await withPassword(server, 5);
    expect(passwordSlot(server)).toMatchObject({ kind: "password", label: "Password" });

    const phone = await device(server);
    expect(status(phone)).toBe("locked");
    const key = exportKey(5);
    expect(await phone.sync.unlockPassword(phone.id, key)).toBe("unlocked");
    expect(zeroed(key)).toBe(true);
    expect(status(phone)).toBe("synced");
    expect(titles(phone)).toContain("Behind the password");
    expect(passwordSlot(server)?.lastUsedAt).toBeTruthy();
    // Nothing the device sent holds the export key.
    expect(server.sent.join("\n")).not.toContain(encoded(5));

    // An unlocked device has nothing to do with it, and still zeroes it.
    const again = exportKey(5);
    expect(await phone.sync.unlockPassword(phone.id, again)).toBe("none");
    expect(zeroed(again)).toBe(true);
  });

  test("a vault without a password slot leaves the device locked", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const phone = await device(server);
    const key = exportKey(5);
    expect(await phone.sync.unlockPassword(phone.id, key)).toBe("none");
    expect(zeroed(key)).toBe(true);
    expect(status(phone)).toBe("locked");
    expect(laptop.sync.passwordStale(laptop.id)).toBe(false);
  });

  test("a password change wraps the slot again with the new export key", async () => {
    const server = new Server();
    const laptop = await withPassword(server, 5);
    const before = passwordSlot(server);

    const key = exportKey(6);
    expect(await laptop.sync.rewrapPassword(laptop.id, key)).toBe("rewrapped");
    expect(zeroed(key)).toBe(true);
    const after = passwordSlot(server);
    expect(after?.id).toBe(before?.id);
    expect(after?.wrap).not.toBe(before?.wrap);
    expect(server.vault?.slots).toHaveLength(3);

    // The new password unlocks; the old one's export key finds the slot stale.
    const phone = await device(server);
    expect(await phone.sync.unlockPassword(phone.id, exportKey(5))).toBe("stale");
    expect(phone.sync.passwordStale(phone.id)).toBe(true);
    expect(status(phone)).toBe("locked");
    expect(await phone.sync.unlockPassword(phone.id, exportKey(6))).toBe("unlocked");
    expect(phone.sync.passwordStale(phone.id)).toBe(false);
    expect(titles(phone)).toContain("Behind the password");
  });

  test("a new password on a locked device leaves the slot stale; without one nothing changes", async () => {
    const server = new Server();
    await withPassword(server, 5);
    const phone = await device(server);
    const epoch = server.vault?.epoch;
    const key = exportKey(6);
    expect(await phone.sync.rewrapPassword(phone.id, key)).toBe("stale");
    expect(zeroed(key)).toBe(true);
    expect(phone.sync.passwordStale(phone.id)).toBe(true);
    expect(server.vault?.epoch).toBe(epoch);

    const other = new Server();
    const plain = await device(other);
    await enable(plain);
    expect(await plain.sync.rewrapPassword(plain.id, exportKey(6))).toBe("none");
    expect(other.vault?.slots.some((slot) => slot.kind === "password")).toBe(false);
  });

  test("a slot the server marks stale is skipped, and replaced after unlocking another way", async () => {
    const server = new Server();
    const laptop = await withPassword(server, 5);
    // A recovery reset or an administrator's enrollment: the server's hint, not sealed.
    for (const slot of server.vault?.slots ?? []) {
      if (slot.kind === "password") slot.stale = true;
    }
    const phone = await device(server);
    const key = exportKey(5);
    expect(await phone.sync.unlockPassword(phone.id, key)).toBe("stale");
    expect(zeroed(key)).toBe(true);
    expect(phone.sync.passwordStale(phone.id)).toBe(true);
    expect(status(phone)).toBe("locked");

    // Unlocked another way, the phone replaces it with the current password's export key.
    await phone.sync.unlock(phone.id, PASSPHRASE);
    const id = passwordSlot(server)?.id;
    await phone.sync.addPassword(phone.id, exportKey(7));
    expect(passwordSlot(server)?.id).toBe(id);
    expect(passwordSlot(server)?.stale).toBeUndefined();
    expect(phone.sync.passwordStale(phone.id)).toBe(false);

    const tablet = await device(server);
    expect(await tablet.sync.unlockPassword(tablet.id, exportKey(7))).toBe("unlocked");
    expect(laptop.sync.encryption(laptop.id).unlocked).toBe(true);
  });

  test("a rekey opens the slot with the sign-in's export key and wraps it with the rekey's", async () => {
    const server = new Server();
    const laptop = await withPassword(server, 5);
    const before = passwordSlot(server);
    // The rekey moved the record to the current setup: the server marks the slot stale.
    for (const slot of server.vault?.slots ?? []) {
      if (slot.kind === "password") slot.stale = true;
    }

    const phone = await device(server);
    const [previous, next] = [exportKey(5), exportKey(6)];
    expect(await phone.sync.rekeyPassword(phone.id, previous, next)).toBe("unlocked");
    expect(zeroed(previous) && zeroed(next)).toBe(true);
    expect(status(phone)).toBe("synced");
    expect(titles(phone)).toContain("Behind the password");
    const after = passwordSlot(server);
    expect(after?.id).toBe(before?.id);
    expect(after?.wrap).not.toBe(before?.wrap);
    expect(after?.stale).toBeUndefined();
    expect(phone.sync.passwordStale(phone.id)).toBe(false);
    expect(server.sent.join("\n")).not.toContain(encoded(5));
    expect(server.sent.join("\n")).not.toContain(encoded(6));

    // The rekey's export key unlocks from now on; the sign-in's no longer does.
    const tablet = await device(server);
    expect(await tablet.sync.unlockPassword(tablet.id, exportKey(5))).toBe("stale");
    expect(await tablet.sync.unlockPassword(tablet.id, exportKey(6))).toBe("unlocked");

    // An unlocked device wraps it again with the key it holds.
    expect(await laptop.sync.rekeyPassword(laptop.id, exportKey(6), exportKey(7))).toBe("none");
    const watch = await device(server);
    expect(await watch.sync.unlockPassword(watch.id, exportKey(7))).toBe("unlocked");
  });

  test("a rekey whose slot does not open stays stale, and a failed rewrap keeps the unlock", async () => {
    const server = new Server();
    await withPassword(server, 5);
    const phone = await device(server);
    const [previous, next] = [exportKey(9), exportKey(6)];
    expect(await phone.sync.rekeyPassword(phone.id, previous, next)).toBe("stale");
    expect(zeroed(previous) && zeroed(next)).toBe(true);
    expect(phone.sync.passwordStale(phone.id)).toBe(true);
    expect(status(phone)).toBe("locked");

    // The rewrap is refused: the device is unlocked all the same, and the slot reads stale.
    const tablet = await device(server);
    const wrap = passwordSlot(server)?.wrap;
    server.conflict = true;
    expect(await tablet.sync.rekeyPassword(tablet.id, exportKey(5), exportKey(6))).toBe("unlocked");
    server.conflict = false;
    expect(tablet.sync.encryption(tablet.id).unlocked).toBe(true);
    expect(tablet.sync.passwordStale(tablet.id)).toBe(true);
    expect(passwordSlot(server)?.wrap).toBe(wrap);

    // Without a vault nothing changes.
    const plain = await device(new Server());
    expect(await plain.sync.rekeyPassword(plain.id, exportKey(5), exportKey(6))).toBe("none");
  });

  test("a slot another device replaced clears this device's stale mark", async () => {
    const server = new Server();
    const laptop = await withPassword(server, 5);
    await laptop.sync.rewrapPassword(laptop.id, exportKey(6));
    const phone = await device(server);
    expect(await phone.sync.unlockPassword(phone.id, exportKey(5))).toBe("stale");
    expect(phone.sync.passwordStale(phone.id)).toBe(true);

    // The laptop wraps the slot again; the phone's mark was for the old slot.
    await laptop.sync.rewrapPassword(laptop.id, exportKey(7));
    await phone.sync.run(phone.id);
    expect(phone.sync.passwordStale(phone.id)).toBe(false);
    expect(await phone.sync.unlockPassword(phone.id, exportKey(7))).toBe("unlocked");
  });

  test("the password is never the only way to unlock", async () => {
    const server = new Server();
    const laptop = await withPassword(server, 5);
    const passphrase = server.vault?.slots.find((slot) => slot.kind === "passphrase")?.id ?? "";
    await laptop.sync.removeSlot(laptop.id, passphrase);
    const recovery = server.vault?.slots.find((slot) => slot.kind === "recovery_key")?.id ?? "";
    const epoch = server.vault?.epoch;
    await expect(laptop.sync.removeSlot(laptop.id, recovery)).rejects.toThrow(ONLY_PASSWORD);
    expect(server.vault?.epoch).toBe(epoch);
    expect(server.vault?.slots.map((slot) => slot.kind).sort()).toEqual([
      "password",
      "recovery_key",
    ]);
    // The password slot itself can go while another way stays.
    await laptop.sync.removeSlot(laptop.id, passwordSlot(server)?.id ?? "");
    expect(server.vault?.slots.map((slot) => slot.kind)).toEqual(["recovery_key"]);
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
    const kid = server.vault?.kid;
    await expect(phone.sync.prepareEncryption(phone.id, PASSPHRASE)).rejects.toThrow(
      "already on for this account"
    );
    expect(server.vault?.kid).toBe(kid);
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
