// End-to-end encryption through the engine and the Taskies adapter against an in-memory server
// that follows the sync rules of `docs/sync.md`, and the key vault and keyring rules of
// `docs/e2ee.md`.

import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { createProject } from "@taskies/wasm";
import {
  type CreatedKeyring,
  createKeyring,
  isEnvelope,
  type Keyring,
  type NewVault,
  sealFile,
  sealRecord,
  type VaultChange,
  type VaultDisable,
  type VaultHeader,
  type VaultSlot,
} from "@taskies/wasm/crypto";
import { MemoryStore } from "@web/store/memory";
import { keyId, Sync } from "@web/sync/engine";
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
    if (this.vault) return true;
    return (this.records.get("keyring|keyring")?.data as Keyring | undefined)?.enabled === true;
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
    const push = [...(body.push ?? [])].sort(
      (a, b) => Number(b.kind === "keyring") - Number(a.kind === "keyring")
    );
    this.pushes.push(...push);
    const accepted: { kind: string; id: string; seq: number }[] = [];
    const rejected: unknown[] = [];
    for (const change of push) {
      // With a vault, keyring changes are refused and its deletion accepted; without one, the
      // other way round.
      if (change.kind === "keyring" && (change.data === null) !== (this.vault !== undefined)) {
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

/**
 * Turns encryption on as an app version before the key vault did: a keyring, and every record on
 * the server rewritten encrypted under its key.
 */
function legacy(server: Server): CreatedKeyring {
  const ring = createKeyring(PASSPHRASE, 5_000);
  const keyring = ring.keyring;
  server.records.set("keyring|keyring", {
    kind: "keyring",
    id: "keyring",
    data: keyring,
    seq: ++server.seq,
    updatedAt: keyring.updatedAt,
  });
  for (const [key, row] of server.records) {
    if (row.kind === "keyring" || row.data === null) continue;
    const data = sealRecord(ring.key, keyring.kid, row.kind, row.id, row.data);
    server.records.set(key, { ...row, data, seq: ++server.seq });
  }
  return ring;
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
    expect(off).toMatchObject({ enabled: false, kid });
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

  test("a forged keyring stops sync instead of downgrading to plaintext", async () => {
    const server = new Server();
    server.reauth = true;
    const old = await device(server);
    await old.workspace.addTask({ title: "Private", projectId: "shared" });
    await old.sync.run(old.id);
    legacy(server);
    const laptop = await device(server);
    await laptop.sync.unlock(laptop.id, PASSPHRASE);
    expect(server.vault).toBeUndefined();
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
    server.reauth = true;
    legacy(server);
    const laptop = await device(server);
    await laptop.sync.unlock(laptop.id, PASSPHRASE);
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

  test("an older keyring of the same key is ignored, not adopted", async () => {
    const server = new Server();
    server.reauth = true;
    legacy(server);
    const laptop = await device(server);
    await laptop.sync.unlock(laptop.id, PASSPHRASE);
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

  test("a moved account unlocks with its old passphrase and old recovery key", async () => {
    const server = new Server();
    const old = await device(server);
    await old.workspace.addTask({ title: "From the keyring days", projectId: "shared" });
    await old.sync.run(old.id);
    const ring = legacy(server);

    // The first device with the key moves the keyring into a vault: same key, legacy slots.
    const laptop = await device(server);
    expect(status(laptop)).toBe("locked");
    await laptop.sync.unlock(laptop.id, PASSPHRASE);
    expect(status(laptop)).toBe("synced");
    expect(titles(laptop)).toContain("From the keyring days");
    expect(server.vault?.kid).toBe(ring.keyring.kid);
    expect(server.vault?.slots.map((slot) => slot.scheme)).toEqual([
      "taskies/keyring/v1",
      "taskies/keyring/v1",
    ]);
    // The keyring stays for devices on the previous version.
    expect(server.record("keyring", "keyring")?.data).toEqual(ring.keyring);

    // The old passphrase opens the legacy slot, which is replaced by a current one of it.
    const tablet = await device(server);
    await tablet.sync.unlock(tablet.id, PASSPHRASE);
    expect(titles(tablet)).toContain("From the keyring days");
    const passphrase = server.vault?.slots.find((slot) => slot.kind === "passphrase");
    expect(passphrase?.scheme).not.toBe("taskies/keyring/v1");
    expect(server.vault?.epoch).toBe(2);
    expect(server.record("keyring", "keyring")?.data).toEqual(ring.keyring);

    // The old recovery key opens its legacy slot and sets a new passphrase; the keyring, which
    // no longer matches, is deleted.
    const phone = await device(server);
    await phone.sync.recover(phone.id, ring.recovery, "the passphrase after loss");
    expect(titles(phone)).toContain("From the keyring days");
    expect(server.vault?.slots.every((slot) => slot.scheme !== "taskies/keyring/v1")).toBe(true);
    expect(server.record("keyring", "keyring")?.data).toBeNull();
    expect(status(phone)).toBe("synced");

    // The rewrapped recovery key still works, and so does the new passphrase.
    const watch = await device(server);
    await watch.sync.recover(watch.id, ring.recovery, "another passphrase after loss");
    expect(status(watch)).toBe("synced");
    const spare = await device(server);
    await expect(spare.sync.unlock(spare.id, PASSPHRASE)).rejects.toThrow("passphrase is wrong");
    await spare.sync.unlock(spare.id, "another passphrase after loss");
    expect(titles(spare)).toContain("From the keyring days");

    // Devices that hold the key follow every change of the vault.
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("synced");
  });

  test("without a recent sign-in the account keeps its keyring and moves later", async () => {
    const server = new Server();
    server.reauth = true;
    const ring = legacy(server);
    const laptop = await device(server);
    await laptop.sync.unlock(laptop.id, PASSPHRASE);
    expect(status(laptop)).toBe("synced");
    expect(server.vault).toBeUndefined();
    await laptop.workspace.addTask({ title: "Still on the keyring", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(contents(server).every((row) => isEnvelope(row.data))).toBe(true);
    expect(JSON.stringify(contents(server))).not.toContain("Still on the keyring");

    // The keyring path still changes the passphrase.
    await laptop.sync.changePassphrase(laptop.id, "a brand new passphrase");
    const keyring = server.record("keyring", "keyring")?.data as Keyring | undefined;
    expect(keyring?.kid).toBe(ring.keyring.kid);
    expect(server.vault).toBeUndefined();

    server.reauth = false;
    await laptop.sync.run(laptop.id);
    expect(server.vault?.kid).toBe(ring.keyring.kid);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, "a brand new passphrase");
    expect(titles(phone)).toContain("Still on the keyring");
  });

  test("the vault decides over the keyring", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    // A keyring that says off, under a key nobody has: it decides nothing while a vault exists.
    const fake = createKeyring("some other passphrase", 1).keyring;
    server.records.set("keyring|keyring", {
      kind: "keyring",
      id: "keyring",
      data: { id: fake.id, v: 1, enabled: false, kid: fake.kid, seal: fake.seal, updatedAt: 2 },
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
    expect(laptop.sync.getState().status[laptop.id]?.message).toContain("does not match");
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
    const fake = createKeyring("some other passphrase", 1).keyring;
    server.records.set("keyring|keyring", {
      kind: "keyring",
      id: "keyring",
      data: { id: fake.id, v: 1, enabled: false, kid: vault?.kid, seal: fake.seal, updatedAt: 2 },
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
