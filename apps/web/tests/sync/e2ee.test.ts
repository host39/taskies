// End-to-end encryption through the engine and the Taskies adapter against an in-memory server
// that follows the sync rules of `docs/sync.md`, and the key vault rules of `docs/e2ee.md`.

import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import { createProject } from "@taskies/wasm";
import {
  createVault,
  isEnvelope,
  isSealedFile,
  type NewVault,
  type RetiredKey,
  sealFile,
  sealRecord,
  type VaultChange,
  type VaultDisable,
  type VaultHeader,
  type VaultKeys,
  type VaultRotation,
  type VaultSlot,
} from "@taskies/wasm/crypto";
import { type FakeBrowser, FakeKey, fakeBrowser } from "@test/authenticator";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { FakeSharing } from "@test/sharing";
import { MemoryStore } from "@web/store/memory";
import { keyId, Sync } from "@web/sync/engine";
import type { KeyStore } from "@web/sync/keys";
import { readState, TaskiesAdapter } from "@web/sync/taskies";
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
  /** The account's ended keys; a new vault starts above their epochs. */
  retired: RetiredKey[] = [];
  /** Requests that fail as if the connection broke, once each: a path, and how many to let pass. */
  breaks: { path: string; after: number } | undefined;
  /** The sign-in is too old to create a vault (`REAUTH_REQUIRED`). */
  reauth = false;
  /** The second step is too old to replace the key (`STEP_UP_REQUIRED`). */
  stepUp = false;
  /** Why the server refuses the end of encryption, before and after it is signed. */
  needed: string | undefined;
  /** Refuses a signed end, but keeps its statement. */
  hoards = false;
  statement: RetiredKey | undefined;
  /** Another device changes the vault before each change (`VAULT_CONFLICT`). */
  conflict = false;
  /** Every text request body, so tests can check that no secret left the device. */
  sent: string[] = [];
  sharing = new FakeSharing();

  get enabled(): boolean {
    return this.vault !== undefined;
  }

  record(kind: string, id: string): Stored | undefined {
    return this.records.get(`${kind}|${id}`);
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const target = new URL(url);
    const path = target.pathname;
    if (this.breaks && path.startsWith(this.breaks.path) && this.breaks.after-- === 0) {
      this.breaks = undefined;
      throw new TypeError("network");
    }
    if (typeof init.body === "string") this.sent.push(init.body);
    if (path.startsWith("/api/auth/vault")) return this.keys(path, init);
    if (path === "/api/auth/me") return Response.json({ data: { id: this.sharing.user } });
    if (path.startsWith("/api/auth/sharing")) {
      const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
      return this.sharing.answer(target, init.method ?? "GET", body, this.vault);
    }
    if (path === "/api/v1/sync") return this.sync(JSON.parse(String(init.body)), this.vault);
    if (path === "/api/v1/sync/plaintext") return this.sync(JSON.parse(String(init.body)));
    const id = decodeURIComponent(path.split("/").pop() ?? "");
    if (init.method === "PUT") {
      const data = this.record("attachments", id)?.data;
      if (!data) return new Response("{}", { status: 404 });
      const bytes = new Uint8Array(await (init.body as Blob).arrayBuffer());
      if (isEnvelope(data) !== isSealedFile(bytes, bytes.length)) {
        return new Response("{}", { status: 400 });
      }
      this.files.set(id, bytes);
      return new Response("{}", { status: 200 });
    }
    const bytes = this.files.get(id);
    const headers = { "content-length": String(bytes?.length) };
    return bytes ? new Response(bytes.slice(), { headers }) : new Response("{}", { status: 404 });
  };

  /** `/api/auth/vault`: the slot rules, the epoch and the proof, as rsauth checks them. */
  private async keys(path: string, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET";
    const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/api/auth/vault" && method === "GET") {
      return this.vault ? Response.json({ data: this.vault }) : refusal(404, "VAULT_MISSING");
    }
    if (path === "/api/auth/vault/retired") return Response.json({ items: this.retired });
    const ended = Math.max(0, ...this.retired.map((retired) => retired.epoch));
    if (path === "/api/auth/vault/next" && method === "GET") {
      const epoch = Math.max(this.vault?.epoch ?? 0, ended) + 1;
      return Response.json({ data: { epoch } });
    }
    if (path === "/api/auth/vault" && method === "POST") {
      if (this.reauth) return refusal(401, "REAUTH_REQUIRED");
      if (this.vault) return refusal(409, "VAULT_EXISTS");
      const created = body as NewVault;
      const epoch = created.epoch ?? 1;
      if (created.epoch !== undefined && epoch <= ended) {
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
    if (path === "/api/auth/vault/disable" && method === "GET") {
      return this.needed ? refusal(409, this.needed) : new Response(null, { status: 204 });
    }
    const request = body as VaultDisable;
    if ((await digest(request.proof)) !== vault.verifier) return refusal(403, "PROOF_INVALID");
    if (this.conflict || request.epoch !== vault.epoch) return refusal(409, "VAULT_CONFLICT");
    if (path === "/api/auth/vault/disable") {
      if (this.hoards) {
        this.statement = { kid: vault.kid, epoch: vault.epoch, seal: request.retiredSeal };
        return refusal(500, "INTERNAL_ERROR");
      }
      this.sharing.state = undefined;
      this.retired.unshift({ kid: vault.kid, epoch: vault.epoch, seal: request.retiredSeal });
      this.vault = undefined;
      return new Response(null, { status: 204 });
    }
    if (path === "/api/auth/vault/rotate") {
      if (this.stepUp) return refusal(401, "STEP_UP_REQUIRED");
      const { retiredSeal, retiredWrap, proof: _, sharing, ...next } = body as VaultRotation;
      const replaced = { ...next, epoch: vault.epoch + 1 };
      if (!sharing !== !this.sharing.state) return refusal(409, "SHARING_CONFLICT");
      const conflict = sharing && this.sharing.save(sharing, replaced);
      if (conflict) return conflict;
      this.retired.unshift({
        kid: vault.kid,
        epoch: vault.epoch,
        nextKid: next.kid,
        seal: retiredSeal,
        wrap: retiredWrap,
      });
      this.vault = replaced;
      return Response.json({ data: this.vault });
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

  private sync(body: { cursor?: number; push?: Push[] }, vault?: VaultHeader): Response {
    const push = body.push ?? [];
    this.pushes.push(...push);
    const accepted: { kind: string; id: string; seq: number }[] = [];
    const rejected: unknown[] = [];
    for (const change of push) {
      const kid = isEnvelope(change.data) ? change.data.kid : undefined;
      if (change.data !== null && kid !== vault?.kid) {
        const code = !vault
          ? "ENCRYPTION_OFF"
          : kid
            ? "ENCRYPTION_KEY_REPLACED"
            : "ENCRYPTION_REQUIRED";
        rejected.push({
          kind: change.kind,
          id: change.id,
          reason: "invalid",
          message: "form",
          code,
        });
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
async function device(server: Server, keys?: KeyStore) {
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
      keys,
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
  return [...server.records.values()].filter((row) => row.data !== null);
}

/** A device's key, as a browser that keeps it stores it. */
async function keyOf(phone: Device): Promise<VaultKeys> {
  await phone.sync.rememberKey(phone.id, true);
  const { secrets } = await phone.store.loadDevice();
  return JSON.parse(secrets.find((row) => row.id === keyId(phone.id))?.secret ?? "{}");
}

/** The device after a restart: the same storage, a new engine. */
async function restart(phone: Device, server: Server, keys?: KeyStore): Promise<Device> {
  let clock = 1_000_000;
  const now = () => clock++;
  const workspace = await Workspace.open(phone.store, now);
  const adapters = { taskies: new TaskiesAdapter(server.fetch) };
  const sync = await Sync.open(workspace, phone.store, adapters, { now, keys });
  await sync.run(phone.id);
  return { store: phone.store, workspace, sync, id: phone.id };
}

/** The key ids the server's records are encrypted with; `plain` for plaintext. */
function forms(server: Server): string[] {
  const kid = (data: unknown) => (isEnvelope(data) ? data.kid : "plain");
  return [...new Set(contents(server).map((row) => kid(row.data)))];
}

async function replace(phone: Device, passphrase: string): Promise<string> {
  const made = await phone.sync.prepareKey(phone.id, passphrase);
  await phone.sync.replaceKey(phone.id, made);
  return made.recovery;
}

function titles(phone: Device): string[] {
  return phone.workspace.snapshot().tasks.map((task) => task.title);
}

function status(phone: Device): string | undefined {
  return phone.sync.getState().status[phone.id]?.status;
}

function unproven(phone: Device): boolean | undefined {
  return phone.sync.getState().status[phone.id]?.unproven;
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
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ enabled: true, unlocked: true });
    expect(laptop.sync.getState().status[laptop.id]?.status).toBe("synced");
    expect(laptop.sync.encryption(laptop.id).pending).toBe(false);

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
    expect(phone.workspace.snapshot().projects.find((row) => row.id === project.id)?.name).toBe(
      "Secret plans"
    );
    // What the phone made while locked went out encrypted after the unlock.
    expect(contents(server).every((row) => isEnvelope(row.data))).toBe(true);
    expect(server.record("labels", phone.workspace.snapshot().labels[0]?.id ?? "")).toBeDefined();
  });

  test("turning it off rewrites every record in plaintext, and other devices ask once", async () => {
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
    // The ended key's proof stays, so devices that hold it can tell.
    expect(server.retired).toMatchObject([{ kid }]);
    expect(contents(server).length).toBeGreaterThan(0);
    expect(contents(server).some((row) => isEnvelope(row.data))).toBe(false);
    expect(laptop.sync.encryption(laptop.id).enabled).toBe(false);

    // Nobody ended it on the phone: it asks once, then goes on in plaintext.
    await phone.sync.run(phone.id);
    expect(unproven(phone)).toBe(true);
    await phone.sync.confirmEnded(phone.id);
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

  test("plaintext on the server of an encrypted account is encrypted by the next device that unlocks", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const label = { id: "l9", name: "Straggler", order: 0, createdAt: 1, updatedAt: 1 };
    const row = { kind: "labels", id: "l9", data: label, seq: ++server.seq, updatedAt: 1 };
    server.records.set("labels|l9", row);
    const names = (from: Device) => from.workspace.snapshot().labels.map((other) => other.name);
    await laptop.sync.run(laptop.id);
    expect(names(laptop)).not.toContain("Straggler");
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(names(phone)).toContain("Straggler");
    await laptop.sync.run(laptop.id);
    expect(names(laptop)).toContain("Straggler");
    expect(forms(server)).toEqual([server.vault?.kid]);
    expect(server.record("labels", "l9")?.updatedAt).toBe(1);
  });

  test("a record of a key this device does not know is skipped, not a lock", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const stray = sealRecord(createVault(PASSPHRASE, 1).keys, "labels", "stray", {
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

  test("a file that was changed, cut off or swapped for plaintext is refused", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const task = await laptop.workspace.addTask({ title: "With a file", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "notes.txt",
      type: "text/plain",
      bytes: new Uint8Array(100_000).fill(7).buffer,
    });
    await laptop.sync.run(laptop.id);
    const stored = server.files.get(attachment.id) ?? new Uint8Array();
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    server.files.set(attachment.id, stored.slice(0, 70_000));
    await expect(phone.sync.download(attachment.id)).rejects.toThrow("could not be decrypted");
    server.files.set(attachment.id, new Uint8Array(100_000).fill(8));
    await expect(phone.sync.download(attachment.id)).rejects.toThrow("does not match");
    const other = new Blob([new Uint8Array(100_000).fill(8)]);
    const sealed = await sealFile(await keyOf(phone), "another-id", other);
    server.files.set(attachment.id, new Uint8Array(await sealed.arrayBuffer()));
    await expect(phone.sync.download(attachment.id)).rejects.toThrow("could not be decrypted");
    server.files.set(attachment.id, stored);
    expect((await phone.sync.download(attachment.id))?.size).toBe(100_000);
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
    expect(stored?.length).toBe(bytes.byteLength + 36 + 16);
    expect(new TextDecoder().decode(stored)).not.toContain("secret contents");

    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    const downloaded = await phone.sync.download(attachment.id);
    expect(await downloaded?.text()).toBe("the file's secret contents");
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
    expect(server.retired).toMatchObject([{ epoch: 1 }]);
    await laptop.sync.run(laptop.id);
    await enable(laptop);
    expect(server.vault?.epoch).toBe(2);
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("synced");
  });

  test("a device that held the old key follows a new vault after the proof, and never an older epoch", async () => {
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
    // The proof still says off for the phone's key: it follows the new vault, locked.
    await phone.sync.run(phone.id);
    expect(status(phone)).toBe("locked");
    expect(readState(phone.sync.account(phone.id)?.state)).toMatchObject({
      vault: server.vault?.kid,
      vaultEpoch: 2,
    });
    // The first vault again, whose seal the phone's key verifies: its epoch is below what the
    // key's proof says ended it, so it is refused.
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
      "Sign in to this account again first."
    );
    expect(server.vault).toBeUndefined();
    expect(laptop.sync.encryption(laptop.id).enabled).toBe(false);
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

  test("a hidden vault without proof stops sync until the person confirms", async () => {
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
    expect(laptop.sync.getState().status[laptop.id]?.unproven).toBe(true);

    // A proof the server made up does not do either.
    const forged = createVault("some other passphrase", 1).vault.seal;
    server.retired = [{ kid: vault?.kid ?? "", epoch: 1, seal: forged }];
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(server.pushes).toEqual([]);
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ enabled: true, unlocked: true });

    await laptop.sync.confirmEnded(laptop.id);
    expect(status(laptop)).toBe("synced");
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ enabled: false, unlocked: false });
  });

  test("a new recovery key replaces the old one; the last one stays", async () => {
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

    const slot = (kind: string) => server.vault?.slots.find((other) => other.kind === kind)?.id;
    await expect(laptop.sync.removeSlot(laptop.id, slot("recovery_key") ?? "")).rejects.toThrow(
      "always has a recovery key"
    );
    await laptop.sync.removeSlot(laptop.id, slot("passphrase") ?? "");
    expect(server.vault?.slots.map((other) => other.kind)).toEqual(["recovery_key"]);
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

  test("keys and the passphrase can be swapped; the recovery key stays", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Kept through swaps", projectId: "shared" });
    await enable(laptop);
    browser = fakeBrowser(new FakeKey("blue"));
    await laptop.sync.addKey(laptop.id, "Blue");
    const kid = server.vault?.kid;
    const slot = (label: string) =>
      server.vault?.slots.find((other) => other.label === label)?.id ?? "";
    const labels = () => server.vault?.slots.map((other) => other.label).sort();

    await laptop.sync.removeSlot(laptop.id, slot("Passphrase"));
    // A new key replaces the old one; the vault key, and so the data, stays the same.
    browser.key = new FakeKey("green");
    await laptop.sync.addKey(laptop.id, "Green");
    await laptop.sync.removeSlot(laptop.id, slot("Blue"));
    expect(labels()).toEqual(["Green", "Recovery key"]);
    expect(server.vault?.kid).toBe(kid);
    const phone = await device(server);
    await phone.sync.unlockKey(phone.id);
    expect(titles(phone)).toContain("Kept through swaps");

    // A passphrase can be added back, then the key removed.
    await laptop.sync.changePassphrase(laptop.id, "a passphrase added later");
    await laptop.sync.removeSlot(laptop.id, slot("Green"));
    expect(labels()).toEqual(["Passphrase", "Recovery key"]);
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
});

describe("switching rules", () => {
  for (const [kind, name] of [
    ["caldav", "CalDAV"],
    ["webdav", "WebDAV"],
    ["davx", "DAVx⁵"],
  ] as const) {
    test(`encryption and ${name} cannot be enabled together`, async () => {
      const server = new Server();
      const laptop = await device(server);
      const input = {
        kind,
        name: "Work",
        url: kind === "davx" ? "" : "https://dav.example.com",
        username: "me",
        order: 1,
      };
      const connected = await laptop.sync.addAccount(input, kind === "davx" ? undefined : "secret");
      await expect(laptop.sync.prepareEncryption(laptop.id, PASSPHRASE)).rejects.toThrow(
        `Remove the ${name} account Work first`
      );
      await laptop.sync.removeAccount(connected.id, true);
      await enable(laptop);
      await expect(laptop.sync.addAccount(input, "secret")).rejects.toThrow(
        "End-to-end encryption is on for Server"
      );
    });
  }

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
    await laptop.sync.rememberKey(laptop.id, true);
    const secrets = async () => (await laptop.store.loadDevice()).secrets.map((row) => row.id);
    expect(await secrets()).toContain(keyId(laptop.id));
    await laptop.sync.removeAccount(laptop.id, true);
    expect(await secrets()).toEqual([]);
  });
});

describe("replacing the key", () => {
  const NEW = "a passphrase for the new key";

  test("everything is encrypted again, and other devices unlock with the new passphrase", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Rotated", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "a.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("file contents").buffer,
    });
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    const old = server.vault?.kid;
    const before = server.files.get(attachment.id);

    const recovery = await replace(laptop, NEW);
    expect(server.vault?.kid).not.toBe(old);
    expect(forms(server)).toEqual([server.vault?.kid]);
    expect(server.files.get(attachment.id)).not.toEqual(before);
    expect(laptop.sync.encryption(laptop.id).pending).toBe(false);

    await phone.workspace.addLabel("while-away");
    await phone.sync.run(phone.id);
    expect(status(phone)).toBe("locked");
    await expect(phone.sync.unlock(phone.id, PASSPHRASE)).rejects.toThrow();
    await phone.sync.unlock(phone.id, NEW);
    expect(status(phone)).toBe("synced");
    expect(forms(server)).toEqual([server.vault?.kid]);
    expect(await (await phone.sync.download(attachment.id))?.text()).toBe("file contents");

    const tablet = await device(server);
    await tablet.sync.recover(tablet.id, recovery, "the passphrase after loss");
    expect(titles(tablet)).toContain("Rotated");
  }, 20_000);

  test("the sharing key goes with it, and an old second step changes nothing", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const before = structuredClone({ vault: server.vault, sharing: server.sharing.state });
    expect(before.sharing).toBeDefined();
    server.stepUp = true;
    const made = await laptop.sync.prepareKey(laptop.id, NEW);
    const refusedBy = laptop.sync.replaceKey(laptop.id, made);
    await expect(refusedBy).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    expect({ vault: server.vault, sharing: server.sharing.state }).toEqual(before);
    expect(status(laptop)).toBe("synced");

    // The person gave the second step: the same new key goes in, and a new sharing key with it.
    server.stepUp = false;
    await laptop.sync.replaceKey(laptop.id, made);
    expect(status(laptop)).toBe("synced");
    expect(server.sharing.state?.kid).toBe(server.vault?.kid);
    expect(server.sharing.state?.publicKey).not.toEqual(before.sharing?.publicKey);
  }, 20_000);

  test("a sharing key that another device saved meanwhile is read again", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await (await phone.sync.groups(phone.id)).create();
    await replace(laptop, NEW);
    expect(server.sharing.state?.kid).toBe(server.vault?.kid);
    expect(status(laptop)).toBe("synced");
  }, 20_000);

  test("one device is interrupted, another finishes", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Half way", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "a.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("file contents").buffer,
    });
    await enable(laptop);
    const old = server.vault?.kid;
    // The connection breaks after the vault changed, before a record is written.
    server.breaks = { path: "/api/v1/sync", after: 1 };
    await replace(laptop, NEW);
    expect(status(laptop)).toBe("offline");
    expect(laptop.sync.encryption(laptop.id).pending).toBe(true);
    expect(forms(server)).toEqual([old]);

    // The phone reads everything through the new key, and writes it back.
    const phone = await device(server);
    server.breaks = { path: "/api/v1/attachments", after: 0 };
    await phone.sync.unlock(phone.id, NEW);
    expect(status(phone)).toBe("offline");
    await phone.sync.run(phone.id);
    expect(status(phone)).toBe("synced");
    expect(titles(phone)).toContain("Half way");
    expect(await (await phone.sync.download(attachment.id))?.text()).toBe("file contents");
    expect(forms(server)).toEqual([server.vault?.kid]);
    expect(phone.sync.encryption(phone.id).pending).toBe(false);

    await laptop.sync.run(laptop.id);
    expect(laptop.sync.encryption(laptop.id).pending).toBe(false);
    expect(status(laptop)).toBe("synced");
  }, 20_000);

  test("two replacements in a row still open the first key's records", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Two keys ago", projectId: "shared" });
    await enable(laptop);
    const first = structuredClone([...server.records]);
    await replace(laptop, NEW);
    await replace(laptop, "and one more passphrase");
    // As if neither had written anything back.
    server.records = new Map(first.map(([key, row]) => [key, { ...row, seq: ++server.seq }]));
    const phone = await device(server);
    await phone.sync.unlock(phone.id, "and one more passphrase");
    expect(titles(phone)).toContain("Two keys ago");
    expect(forms(server)).toEqual([server.vault?.kid]);
  }, 20_000);
});

describe("turning off", () => {
  test("an interruption keeps the vault, and the next sync finishes", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Halfway out", projectId: "shared" });
    await enable(laptop);
    server.breaks = { path: "/api/v1/sync/plaintext", after: 1 };
    await expect(laptop.sync.disableEncryption(laptop.id)).rejects.toThrow("not off yet");
    expect(server.vault).toBeDefined();
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ enabled: true, leaving: true });
    await laptop.sync.run(laptop.id);
    expect(server.vault).toBeUndefined();
    expect(forms(server)).toEqual(["plain"]);
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ enabled: false, leaving: false });
  });

  test("nothing is signed while the server still needs the vault", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    server.needed = "VAULT_IN_USE";
    await expect(laptop.sync.disableEncryption(laptop.id)).rejects.toThrow("not off yet");
    expect(server.sent.join()).not.toContain("retiredSeal");
    expect(server.vault).toBeDefined();
    server.needed = undefined;
    await laptop.sync.run(laptop.id);
    expect(server.vault).toBeUndefined();
    expect(status(laptop)).toBe("synced");
  });

  test("a device asks about an end that the server refused and kept", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Private", projectId: "shared" });
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    server.hoards = true;
    await expect(laptop.sync.disableEncryption(laptop.id)).rejects.toThrow("not off yet");
    server.hoards = false;
    await laptop.sync.keepEncryption(laptop.id);
    expect(forms(server)).toEqual([server.vault?.kid]);

    // Later the server hides the vault and shows the statement.
    if (!server.statement) throw new Error("no statement");
    server.retired = [server.statement];
    server.vault = undefined;
    server.pushes = [];
    for (const each of [laptop, phone]) {
      await each.workspace.addTask({ title: "Must stay secret", projectId: "shared" });
      await each.sync.run(each.id);
      expect(status(each)).toBe("error");
      expect(unproven(each)).toBe(true);
      expect(each.sync.encryption(each.id)).toMatchObject({ enabled: true, unlocked: true });
    }
    expect(server.pushes).toEqual([]);
    expect(server.sent.join()).not.toContain("Must stay secret");
  });

  test("it can be stopped, which encrypts again what was written back", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Changed my mind", projectId: "shared" });
    await enable(laptop);
    server.breaks = { path: "/api/auth/vault/disable", after: 0 };
    await expect(laptop.sync.disableEncryption(laptop.id)).rejects.toThrow("not off yet");
    expect(forms(server)).toEqual(["plain"]);
    await laptop.sync.keepEncryption(laptop.id);
    expect(forms(server)).toEqual([server.vault?.kid]);
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ leaving: false, pending: false });
  });

  test("records another device encrypted meanwhile are written back", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Mine", projectId: "shared" });
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await phone.workspace.addLabel("straggler");
    // The phone syncs in the moment before the vault goes.
    const honest = server.fetch;
    server.fetch = async (url, init) => {
      if (url.endsWith("/vault/disable")) {
        server.fetch = honest;
        await phone.sync.run(phone.id);
        expect(forms(server).sort()).toEqual([server.vault?.kid, "plain"].sort());
      }
      return honest(url, init);
    };
    const late = await restart(laptop, { fetch: (url, init) => server.fetch(url, init) } as Server);
    await late.sync.unlock(late.id, PASSPHRASE);
    await late.sync.disableEncryption(late.id);
    expect(forms(server)).toEqual(["plain"]);
    expect(late.workspace.snapshot().labels.map((label) => label.name)).toContain("straggler");
    await phone.sync.run(phone.id);
    await phone.sync.confirmEnded(phone.id);
    expect(status(phone)).toBe("synced");
    expect(forms(server)).toEqual(["plain"]);
  });

  test("a device that was away while it was turned off and on again works after unlocking", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await phone.workspace.addLabel("written-while-away");
    await laptop.sync.disableEncryption(laptop.id);
    await laptop.workspace.addTask({ title: "In between", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    await enable(laptop);
    await phone.sync.run(phone.id);
    expect(status(phone)).toBe("locked");
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(status(phone)).toBe("synced");
    expect(titles(phone)).toContain("In between");
    expect(forms(server)).toEqual([server.vault?.kid]);
    await laptop.sync.run(laptop.id);
    expect(laptop.workspace.snapshot().labels.map((label) => label.name)).toContain(
      "written-while-away"
    );
  }, 20_000);
});

describe("a server that lies", () => {
  /** A server whose sync answers are changed before the device gets them. */
  function lying(server: Server, change: (answer: Record<string, unknown>) => void): void {
    const honest = server.fetch;
    server.fetch = async (url, init) => {
      const response = await honest(url, init);
      if (!url.endsWith("/api/v1/sync")) return response;
      const answer = await response.json();
      change(answer);
      return Response.json(answer);
    };
  }

  function live(server: Server): Server {
    return { fetch: (url, init) => server.fetch(url, init) } as Server;
  }

  test("records without the current key are refused once everything is encrypted", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Genuine", projectId: "shared" });
    await enable(laptop);
    const lost = await keyOf(laptop);
    await replace(laptop, "a passphrase for the new key");
    const pushed = server.pushes.length;
    const forged = { ...task, title: "Forged" };
    for (const data of [forged, sealRecord(lost, "tasks", task.id, forged)]) {
      const row = { kind: "tasks", id: task.id, data, updatedAt: 9e12, seq: ++server.seq };
      server.records.set(`tasks|${task.id}`, row);
      await laptop.sync.run(laptop.id);
      expect(titles(laptop)).toEqual(["Genuine"]);
      expect(laptop.sync.getState().status[laptop.id]?.message).toBeDefined();
    }
    expect(server.pushes).toHaveLength(pushed);
  }, 20_000);

  test("a vault that this device ended does not come back", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Mine", projectId: "shared" });
    await enable(laptop);
    const { vault } = server;
    await laptop.sync.disableEncryption(laptop.id);
    expect(status(laptop)).toBe("synced");
    // The server said that it is gone, and has it all the same.
    server.vault = vault;
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(laptop.sync.encryption(laptop.id).unlocked).toBe(false);
    const again = await restart(laptop, server);
    await expect(again.sync.unlock(again.id, PASSPHRASE)).rejects.toThrow();
    // Without it, encryption is off as before, and can be turned on again.
    server.vault = undefined;
    await again.sync.run(again.id);
    expect(status(again)).toBe("synced");
    await enable(again);
    expect(server.vault).toBeDefined();
    expect(status(again)).toBe("synced");
  }, 20_000);

  test("a restored backup is read again and encrypted", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Now", projectId: "shared" });
    await enable(laptop);
    const data = { ...task, title: "From the backup" };
    const row = { kind: "tasks", id: task.id, data, updatedAt: 9e12, seq: ++server.seq };
    server.records.set(`tasks|${task.id}`, row);
    await laptop.sync.readRestored(laptop.id);
    expect(titles(laptop)).toEqual(["From the backup"]);
    expect(forms(server)).toEqual([server.vault?.kid]);
  });

  test("a list of the account cannot become somebody else's", async () => {
    const server = new Server();
    const laptop = await device(server);
    const project = await laptop.workspace.addProject({ name: "Private", account: laptop.id });
    const task = await laptop.workspace.addTask({ title: "Mine", projectId: project.id });
    await enable(laptop);
    const share = { id: project.id, role: "editor", owner: crypto.randomUUID(), group: "theirs" };
    lying(server, (answer) => {
      answer.shares = [share];
    });
    const again = await restart(laptop, live(server));
    await again.sync.unlock(again.id, PASSPHRASE);
    await again.workspace.updateTask(task.id, { title: "Still mine" });
    await again.sync.run(again.id);
    expect(readState(again.sync.account(again.id)?.state).shares).toEqual({});
    expect(again.sync.getState().status[again.id]?.message).toContain("somebody else");

    // A new device learns whose list it is from the records.
    const phone = await device(live(server));
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await phone.workspace.updateTask(task.id, { title: "Mine on the phone" });
    await phone.sync.run(phone.id);
    expect(forms(server)).toEqual([server.vault?.kid]);
    const row = server.record("tasks", task.id);
    expect(row?.data).toMatchObject({ kid: server.vault?.kid });
    expect(titles(phone)).toEqual(["Mine on the phone"]);
  }, 20_000);

  test("a device that refused plaintext gets it once the person confirms the end", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Before", projectId: "shared" });
    await enable(laptop);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await laptop.workspace.updateTask(task.id, { title: "After" });
    server.breaks = { path: "/api/auth/vault/disable", after: 0 };
    await expect(laptop.sync.disableEncryption(laptop.id)).rejects.toThrow("not off yet");
    await phone.sync.run(phone.id);
    expect(titles(phone)).toEqual(["Before"]);
    expect(forms(server)).toEqual(["plain"]);
    await laptop.sync.run(laptop.id);
    await phone.sync.run(phone.id);
    expect(titles(phone)).toEqual(["Before"]);
    await phone.sync.confirmEnded(phone.id);
    expect(titles(phone)).toEqual(["After"]);
  }, 20_000);
});

describe("where the key stays", () => {
  test("a browser forgets it at a reload unless the person keeps it there", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ kept: false, optional: true });
    expect(JSON.stringify(await laptop.store.loadDevice())).not.toContain('"key"');
    const again = await restart(laptop, server);
    expect(status(again)).toBe("locked");
    await again.sync.unlock(again.id, PASSPHRASE);
    await again.sync.rememberKey(again.id, true);
    const kept = await restart(again, server);
    expect(status(kept)).toBe("synced");
    expect(kept.sync.encryption(kept.id)).toMatchObject({ unlocked: true, kept: true });
    // Signing out removes it.
    await kept.sync.setSecret(kept.id, undefined);
    expect((await kept.store.loadDevice()).secrets).toEqual([]);
  });

  test("the apps use the system's secret store, and only memory without one", async () => {
    const server = new Server();
    const entries = new Map<string, string>();
    const vault: KeyStore = {
      load: async (account) => entries.get(account.id),
      save: async (account, key) => void entries.set(account.id, key),
      remove: async (account) => void entries.delete(account.id),
    };
    const laptop = await device(server, vault);
    await enable(laptop);
    expect(entries.size).toBe(1);
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ kept: true, optional: false });
    expect(JSON.stringify(await laptop.store.loadDevice())).not.toContain('"key"');
    const again = await restart(laptop, server, vault);
    expect(status(again)).toBe("synced");
    await again.sync.removeAccount(again.id, true);
    expect(entries.size).toBe(0);

    const refuse = async () => Promise.reject(new Error("no secret service"));
    const phone = await device(server, { load: refuse, save: refuse, remove: refuse });
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(status(phone)).toBe("synced");
    expect(phone.sync.encryption(phone.id)).toMatchObject({ kept: false, optional: false });
    expect(JSON.stringify(await phone.store.loadDevice())).not.toContain('"key"');
  });
});
