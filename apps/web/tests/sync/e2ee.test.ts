// End-to-end encryption through the engine and the Taskies adapter against an in-memory server
// that follows the sync rules of `docs/sync.md`, and the key vault rules of `docs/e2ee.md`.

import {
  approveVaultTransferRequestSchema,
  type VaultTransferOffer,
  vaultRetiredPageSize,
  vaultTransferOfferSchema,
  vaultTransferRequestSchema,
} from "@rsauth/contracts";
import { afterEach, beforeAll, describe, expect, rstest, test } from "@rstest/core";
import { apiRoutes } from "@taskies/contracts";
import { createProject } from "@taskies/wasm";
import {
  createVault,
  importFileKey,
  isEnvelope,
  isSealedFile,
  isShared,
  ListKeys,
  listGroup,
  type NewVault,
  openFile,
  openRecord,
  type RetiredKey,
  sealFile,
  sealRecord,
  type VaultChange,
  type VaultHeader,
  type VaultKeys,
  type VaultRotation,
  type VaultSlot,
} from "@taskies/wasm/crypto";
import { type FakeBrowser, FakeKey, fakeBrowser } from "@test/authenticator";
import { loadTestCrypto, loadTestDomain, loadTestVault } from "@test/domain";
import { FakeSharing } from "@test/sharing";
import { serverPublicKey, testVault } from "@test/vault";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { confirmed } from "@web/sync/auth";
import { Sync } from "@web/sync/engine";
import type { KeyStore } from "@web/sync/keys";
import { readState, TaskiesAdapter } from "@web/sync/taskies";
import { defaultOptions } from "@web/views/options";
import { Workspace } from "@web/workspace/workspace";
import { IDBFactory } from "fake-indexeddb";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
});

type Stored = { kind: string; id: string; data: unknown; seq: number; updatedAt: number };
type Push = {
  kind: string;
  id: string;
  data: unknown;
  updatedAt: number;
  base: number | null;
  createIfMissing?: boolean;
};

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
  uploadedFiles = 0;
  dropAttachmentResponse = false;
  seq = 0;
  pushes: Push[] = [];
  vault: VaultHeader | undefined;
  endToEndByDefault = false;
  transfer:
    | { offer: VaultTransferOffer; receiver: string | null; sealed: string | null }
    | undefined;
  /** The account's ended keys; a new vault starts above their epochs. */
  retired: RetiredKey[] = [];
  /** Requests that fail as if the connection broke, once each: a path, and how many to let pass. */
  breaks: { path: string; after: number } | undefined;
  /** The second step is too old to replace the key (`STEP_UP_REQUIRED`). */
  stepUp = false;
  reauth = false;
  /**
   * The server does not give out its copy of the key. It cannot hand one over here anyway:
   * `taskies.live.test.ts` covers that with a real server.
   */
  closed = false;
  /** Another device changes the vault before each change (`VAULT_CONFLICT`). */
  conflict = false;
  /** Every text request body, so tests can check that no secret left the device. */
  sent: string[] = [];
  sharing = new FakeSharing();
  sharePeople: string[] = [];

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
    if (path === "/api/auth/setup") {
      return Response.json({ data: { endToEndByDefault: this.endToEndByDefault } });
    }
    if (path.startsWith("/api/auth/vault/transfer")) return this.relay(path, init);
    if (path.startsWith("/api/auth/vault")) return this.keys(target, init);
    if (path === "/api/auth/me") return Response.json({ data: { id: this.sharing.user } });
    if (
      path === apiRoutes.listKeys ||
      path === apiRoutes.cleanListKeys ||
      path.startsWith("/api/auth/sharing")
    ) {
      const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
      return this.sharing.answer(target, init.method ?? "GET", body, this.vault);
    }
    if (path === "/api/v1/sync") {
      const body = JSON.parse(String(init.body)) as { cursor?: number; push?: Push[] };
      const response = this.sync(body, this.vault);
      if (this.dropAttachmentResponse && body.push?.some(({ kind }) => kind === "attachments")) {
        this.dropAttachmentResponse = false;
        throw new TypeError("network");
      }
      return response;
    }
    const id = decodeURIComponent(path.split("/").pop() ?? "");
    if (init.method === "PUT") {
      const data = this.record("attachments", id)?.data;
      if (!data) return new Response("{}", { status: 404 });
      const bytes = new Uint8Array(await (init.body as Blob).arrayBuffer());
      if (!isSealedFile(bytes, bytes.length)) {
        return new Response("{}", { status: 400 });
      }
      this.files.set(id, bytes);
      this.uploadedFiles++;
      return new Response("{}", { status: 200 });
    }
    const bytes = this.files.get(id);
    const headers = { "content-length": String(bytes?.length) };
    return bytes ? new Response(bytes.slice(), { headers }) : new Response("{}", { status: 404 });
  };

  private relay(path: string, init: RequestInit): Response {
    const body: unknown = JSON.parse(String(init.body));
    const session = new Headers(init.headers).get("authorization");
    if (path === "/api/auth/vault/transfer") {
      const offer = vaultTransferOfferSchema.parse(body);
      const current = this.transfer;
      const secondsLeft = (current?.offer.expiresAt ?? 0) - Math.floor(Date.now() / 1000);
      if (current && current.receiver !== session && secondsLeft > 0) {
        const retryAfterSecs = secondsLeft;
        return Response.json(
          {
            error: "Another device has a transfer open.",
            code: "VAULT_TRANSFER_PENDING",
            details: { retryAfterSecs },
          },
          { status: 409, headers: { "Retry-After": String(retryAfterSecs) } }
        );
      }
      this.transfer = { offer, receiver: session, sealed: null };
      return new Response(null, { status: 204 });
    }
    const approval = path.endsWith("/approve")
      ? approveVaultTransferRequestSchema.parse(body)
      : undefined;
    const { requestId } = approval ?? vaultTransferRequestSchema.parse(body);
    const transfer = this.transfer;
    if (transfer?.offer.requestId !== requestId) return refusal(404, "NOT_FOUND");
    if (path.endsWith("/collect") && session === transfer.receiver) {
      if (transfer.sealed) this.transfer = undefined;
      return Response.json({ data: { sealed: transfer.sealed } });
    }
    if (session === transfer.receiver) return refusal(404, "NOT_FOUND");
    if (path.endsWith("/offer")) return Response.json({ data: transfer.offer });
    if (approval) {
      transfer.sealed = approval.sealed;
      return new Response(null, { status: 204 });
    }
    return refusal(404, "NOT_FOUND");
  }

  /** `/api/auth/vault`: the slot rules, the epoch and the proof, as rsauth checks them. */
  private async keys(url: URL, init: RequestInit): Promise<Response> {
    const path = url.pathname;
    const method = init.method ?? "GET";
    const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/api/auth/vault" && method === "GET") {
      return this.vault ? Response.json({ data: this.vault }) : refusal(404, "VAULT_MISSING");
    }
    if (path === "/api/auth/vault/retired") {
      const after = Number(url.searchParams.get("after"));
      const items = this.retired
        .filter(({ epoch }) => epoch > after)
        .slice(0, vaultRetiredPageSize)
        .map((key) => ({ ...key, retiredAt: new Date(0).toISOString() }));
      return Response.json({ items });
    }
    const ended = Math.max(0, ...this.retired.map((retired) => retired.epoch));
    if (path === "/api/auth/vault/next" && method === "GET") {
      const epoch = Math.max(this.vault?.epoch ?? 0, ended) + 1;
      return Response.json({ data: { epoch } });
    }
    if (path === "/api/auth/vault/server" && method === "GET") {
      return Response.json({ data: { publicKey: serverPublicKey() } });
    }
    if (path === "/api/auth/vault" && method === "POST") {
      if (this.vault) return refusal(409, "VAULT_EXISTS");
      const { sharing, serverKey: _, ...created } = body as NewVault;
      const slots = created.slots.map((slot) => ({ ...slot, lastUsedAt: null }));
      const vault = { ...created, epoch: created.epoch ?? 1, slots };
      const conflict = this.sharing.save(sharing, vault);
      if (conflict) return conflict;
      this.vault = vault;
      return Response.json({ data: this.vault }, { status: 201 });
    }
    const vault = this.vault;
    if (!vault) return refusal(404, "VAULT_MISSING");
    if (path === "/api/auth/vault/open") {
      const held = vault.slots.some((slot) => slot.kind === "server");
      return held && !this.closed
        ? Response.json({ data: { kid: vault.kid, sealed: "unused" } })
        : refusal(403, "VAULT_CLOSED");
    }
    if (path === "/api/auth/vault/start-over") {
      this.retired.push({ kid: vault.kid, epoch: vault.epoch });
      this.vault = undefined;
      this.sharing.reset();
      this.records.clear();
      this.files.clear();
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/used")) {
      const id = path.split("/").at(-2);
      vault.slots = vault.slots.map((slot) =>
        slot.id === id ? { ...slot, lastUsedAt: new Date(1_800_000_000_000).toISOString() } : slot
      );
      return new Response(null, { status: 204 });
    }
    const request = body as VaultChange;
    if ((await digest(request.proof)) !== vault.verifier) return refusal(403, "PROOF_INVALID");
    if (this.conflict || request.epoch !== vault.epoch) return refusal(409, "VAULT_CONFLICT");
    if (path === "/api/auth/vault/rotate") {
      if (this.reauth) return refusal(401, "REAUTH_REQUIRED");
      if (this.stepUp) return refusal(401, "STEP_UP_REQUIRED");
      const {
        retiredSeal,
        retiredWrap,
        proof: _,
        sharing,
        own,
        serverKey: __,
        ...next
      } = body as VaultRotation;
      const replaced = { ...next, epoch: vault.epoch + 1 };
      if (!sharing !== !this.sharing.state) return refusal(409, "SHARING_CONFLICT");
      const conflict = sharing && this.sharing.save(sharing, replaced, own);
      if (conflict) return conflict;
      this.retired.push({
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

  private formCode(data: unknown, vault?: VaultHeader): string | undefined {
    if (data === null) return undefined;
    if (isShared(data)) {
      if (data.shared.kid !== this.sharing.kid(data.group)) return "ENCRYPTION_KEY_REPLACED";
      if (!data.own) return undefined;
      data = data.own;
    }
    const kid = isEnvelope(data) ? data.kid : undefined;
    if (kid === vault?.kid) return undefined;
    if (!vault) return "ENCRYPTION_NOT_SET_UP";
    return kid ? "ENCRYPTION_KEY_REPLACED" : "ENCRYPTION_REQUIRED";
  }

  private sync(body: { cursor?: number; push?: Push[] }, vault?: VaultHeader): Response {
    const push = body.push ?? [];
    this.pushes.push(...push);
    const accepted: { kind: string; id: string; seq: number }[] = [];
    const rejected: unknown[] = [];
    for (const change of push) {
      const code = this.formCode(change.data, vault);
      if (code) {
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
      if (
        current &&
        (change.createIfMissing ||
          (change.base !== current.seq && change.updatedAt <= current.updatedAt))
      ) {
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
    const shares = [...this.records.values()].flatMap(({ kind, id, data }) =>
      kind === "projects" && this.sharePeople.length > 0 && isShared(data)
        ? [
            {
              id,
              role: "owner",
              owner: this.sharing.user,
              group: data.group,
              people: this.sharePeople,
            },
          ]
        : []
    );
    return Response.json({ cursor: top, accepted, rejected, pull, more: false, shares });
  }
}

const PASSPHRASE = "correct horse battery";

/** A device: its own store, workspace and engine, one Taskies account on `server`. */
async function device(server: Server, keys?: KeyStore, browser = false, token = "token") {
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
  const input = { name: "Server", url: "https://tasks.example.com", order: 0 };
  const account = browser
    ? await sync.connectTaskies(input, token)
    : await sync.addAccount({ ...input, kind: "taskies" }, token);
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

function signInAs(server: Server) {
  rstest.stubGlobal("fetch", async () =>
    Response.json({
      data: { id: server.sharing.user, username: "alice", displayName: "Alice", pending: false },
    })
  );
}

type Device = Awaited<ReturnType<typeof device>>;

/** Switches to "Only my devices can open it" with a passphrase; returns the recovery key. */
async function enable(phone: Device): Promise<string> {
  await phone.sync.run(phone.id);
  return replace(phone, PASSPHRASE);
}

function contents(server: Server): Stored[] {
  return [...server.records.values()].filter((row) => row.data !== null);
}

/** Capture the test device's key through the native secret-store interface. */
function testKeys() {
  let stored: string | undefined;
  return {
    load: async () => stored,
    save: async (_account: unknown, key: string) => {
      stored = key;
    },
    remove: async () => {
      stored = undefined;
    },
    read: () => JSON.parse(stored ?? "{}") as VaultKeys,
  };
}

/** What the account's vault says about who can open it. */
function open(server: Server): "server" | "end_to_end" {
  return server.vault?.slots.some((slot) => slot.kind === "server") ? "server" : "end_to_end";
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

/** The key IDs of account-encrypted fields; `plain` means an unsealed record. */
function forms(server: Server): string[] {
  const kid = (data: unknown) => (isEnvelope(data) ? data.kid : "plain");
  return [
    ...new Set(
      contents(server).flatMap(({ data }) => {
        if (!isShared(data)) return [kid(data)];
        return data.own ? [data.own.kid] : [];
      })
    ),
  ];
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
  test("a first sign-in encrypts everything without asking", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Buy a boat", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("synced");
    expect(open(server)).toBe("server");
    expect(server.vault?.slots.map((slot) => slot.kind)).toEqual(["server"]);
    expect(contents(server).length).toBeGreaterThan(0);
    expect(forms(server)).toEqual([server.vault?.kid]);
    expect(JSON.stringify([...server.records.values()])).not.toContain("Buy a boat");
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ access: "server", unlocked: true });
  });

  test("keeps an oversized note queued without sending an oversized record", async () => {
    const server = new Server();
    const keys = testKeys();
    const phone = await device(server, keys);
    const task = await phone.workspace.addTask({ title: "Article", projectId: "shared" });
    await phone.sync.run(phone.id);
    server.pushes.length = 0;
    const notes = "漢".repeat(70_000);
    await phone.workspace.updateTask(task.id, { notes });
    await phone.sync.run(phone.id);
    const reopened = await restart(phone, server, keys);
    expect(server.pushes.some(({ id }) => id === task.id)).toBe(false);
    expect(reopened.sync.pending(phone.id)).toBe(1);
    expect(reopened.workspace.task(task.id)?.notes).toBe(notes);
    expect(reopened.sync.getState().status[phone.id]?.message).toContain("256 KiB maximum");

    await reopened.workspace.updateTask(task.id, { notes: "Shorter" });
    await reopened.sync.run(phone.id);
    expect(reopened.sync.pending(phone.id)).toBe(0);
    expect(reopened.sync.getState().status[phone.id]?.message).toBeUndefined();
  });

  test("retains a server refusal through restart and a later reply without acknowledgement", async () => {
    const server = new Server();
    const originalFetch = server.fetch;
    let refusedTask: string | undefined;
    let saved: Stored | undefined;
    let includeRefusal = true;
    server.fetch = async (url, init) => {
      if (!refusedTask || !new URL(url).pathname.endsWith("/api/v1/sync")) {
        return originalFetch(url, init);
      }
      const body = JSON.parse(String(init?.body)) as { cursor: number; push?: Push[] };
      if (!body.push?.some(({ id }) => id === refusedTask)) return originalFetch(url, init);
      const rejected = includeRefusal
        ? [{ kind: "tasks", id: refusedTask, reason: "invalid", message: "Invalid record" }]
        : [];
      return Response.json({
        cursor: body.cursor,
        accepted: [],
        rejected,
        pull: includeRefusal ? [saved] : [],
        more: false,
      });
    };
    const keys = testKeys();
    const phone = await device(server, keys);
    const task = await phone.workspace.addTask({ title: "Article", projectId: "shared" });
    await phone.sync.run(phone.id);
    saved = server.record("tasks", task.id);
    if (!saved) throw new Error("Missing test task");
    refusedTask = task.id;
    await phone.workspace.updateTask(task.id, { notes: "Keep my unsent note" });
    await phone.sync.run(phone.id);
    expect(phone.sync.getState().status[phone.id]?.message).toContain("Invalid record");
    includeRefusal = false;
    const reopened = await restart(phone, server, keys);
    expect(reopened.sync.pending(phone.id)).toBe(1);
    expect(reopened.workspace.task(task.id)?.notes).toBe("Keep my unsent note");
    expect(reopened.sync.getState().status[phone.id]?.message).toContain("Invalid record");

    refusedTask = undefined;
    await reopened.sync.run(phone.id);
    expect(reopened.sync.pending(phone.id)).toBe(0);
    expect(reopened.sync.getState().status[phone.id]?.message).toBeUndefined();
  });

  test("sync waits for retired key history even when the current key has not changed", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Keep it queued", projectId: "shared" });
    server.breaks = { path: "/api/auth/vault/retired", after: 0 };

    await laptop.sync.run(laptop.id, true);
    expect(status(laptop)).toBe("offline");
    expect(server.record("tasks", task.id)).toBeUndefined();
    expect((await laptop.store.loadDevice()).outbox.some(({ record }) => record === task.id)).toBe(
      true
    );

    await laptop.sync.run(laptop.id, true);
    expect(status(laptop)).toBe("synced");
    expect(server.record("tasks", task.id)).toBeDefined();
  });

  test("switching to only my devices encrypts again, and a new device must unlock", async () => {
    const server = new Server();
    const laptop = await device(server);
    const project = await laptop.workspace.addProject({ name: "Secret plans", account: laptop.id });
    await laptop.workspace.addTask({ title: "Buy a boat", projectId: project.id });
    await laptop.sync.run(laptop.id);
    const before = forms(server);

    const recovery = await enable(laptop);
    expect(recovery.split("-")).toHaveLength(11);
    expect(open(server)).toBe("end_to_end");
    expect(forms(server)).toEqual([server.vault?.kid]);
    expect(forms(server)).not.toEqual(before);
    expect(JSON.stringify([...server.records.values()])).not.toContain("Buy a boat");
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({
      access: "end_to_end",
      unlocked: true,
      pending: false,
    });
    expect(status(laptop)).toBe("synced");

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

  test("letting the server open it again encrypts nothing again", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Back again", projectId: "shared" });
    await enable(laptop);
    const [kid, records] = [server.vault?.kid, structuredClone([...server.records])];
    await laptop.sync.openToServer(laptop.id);
    expect(open(server)).toBe("server");
    expect(server.vault?.kid).toBe(kid);
    expect([...server.records]).toEqual(records);
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ access: "server", unlocked: true });
    expect(status(laptop)).toBe("synced");
  }, 20_000);

  test("a record of a key this device does not know is skipped, not a lock", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const stray = sealRecord(testVault().keys, "labels", "stray", {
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
    const keys = testKeys();
    const phone = await device(server, keys);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    server.files.set(attachment.id, stored.slice(0, 70_000));
    await expect(phone.sync.download(attachment.id)).rejects.toThrow("could not be decrypted");
    server.files.set(attachment.id, new Uint8Array(100_000).fill(8));
    await expect(phone.sync.download(attachment.id)).rejects.toThrow("could not be decrypted");
    const sealed = await sealFile(
      keys.read(),
      attachment.id,
      new Blob([new Uint8Array(100_000).fill(7)])
    );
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
    expect(server.vault?.epoch).toBe(3);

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
    const keys = testKeys();
    const laptop = await device(server, keys);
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
    const record = server.record("attachments", attachment.id)?.data;
    if (!isEnvelope(record) || !stored) throw new Error("Missing attachment");
    const { key: fileKey } = openRecord(keys.read(), "attachments", attachment.id, record) as {
      key: string;
    };
    await expect(
      openFile(keys.read(), attachment.id, new Blob([stored.slice()]))
    ).rejects.toThrow();
    const opened = await openFile(
      importFileKey(fileKey),
      attachment.id,
      new Blob([stored.slice()])
    );
    expect(await opened.text()).toBe("the file's secret contents");
    expect(server.sent.join("")).not.toContain(fileKey);
    expect(JSON.stringify(laptop.workspace.snapshot())).not.toContain(fileKey);
    const meta = (await laptop.store.loadDevice()).meta.find(
      ({ id }) => id === syncKey(laptop.id, "attachments", attachment.id)
    );
    expect(meta?.attachmentRecord).toEqual(record);
    expect(JSON.stringify(meta)).not.toContain(fileKey);

    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    const downloaded = await phone.sync.download(attachment.id);
    expect(await downloaded?.text()).toBe("the file's secret contents");
  });
});

describe("first private sign-in", () => {
  afterEach(() => {
    rstest.unstubAllGlobals();
  });

  test("waits for recovery confirmation before writing anything", async () => {
    const server = new Server();
    server.endToEndByDefault = true;
    signInAs(server);
    const opener = await device(server, testKeys(), true);
    await opener.workspace.addTask({ title: "Keep This Task", projectId: "shared" });
    await opener.sync.run(opener.id);
    expect(opener.sync.getState().status[opener.id]?.encryptionSetup).toBe(true);
    const setup = await opener.sync.prepareEncryptionSetup(opener.id);
    expect(server.vault).toBeUndefined();
    expect(server.pushes).toEqual([]);

    await setup.confirm();

    expect(opener.sync.encryption(opener.id)).toMatchObject({
      access: "end_to_end",
      unlocked: true,
    });
    expect(server.vault?.slots.map(({ kind }) => kind)).toEqual(["recovery_key"]);
    expect(forms(server)).not.toContain("plain");
    expect(server.sent.join(" ")).not.toContain(setup.recovery);

    const other = await device(server, testKeys(), true, "recovery-session");
    await other.sync.run(other.id);
    await other.sync.recover(other.id, setup.recovery, PASSPHRASE);
    expect(titles(other)).toContain("Keep This Task");
  });
});

describe("device vault transfer", () => {
  beforeAll(loadTestVault);
  afterEach(() => {
    rstest.unstubAllGlobals();
  });

  test("relays an approval without sending the displayed code or the data key", async () => {
    const server = new Server();
    signInAs(server);
    const keys = testKeys();
    const sender = await device(server, keys, true, "sender-session");
    await enable(sender);
    await sender.workspace.addTask({ title: "Transfer This Task", projectId: "shared" });
    await sender.sync.run(sender.id);

    const recipient = await device(server, testKeys(), true, "recipient-session");
    await recipient.sync.run(recipient.id);
    const pending = await recipient.sync.beginVaultTransfer(recipient.id);
    try {
      expect(await pending.collect()).toBe(false);
      await sender.sync.approveVaultTransfer(sender.id, pending.code);
      expect(await pending.collect()).toBe(true);
      expect(titles(recipient)).toContain("Transfer This Task");
      expect(server.sent.join(" ")).not.toContain(pending.code);
      expect(server.sent.join(" ")).not.toContain(keys.read().key);
    } finally {
      pending.close();
    }
  });

  test("reports the wait when a different session already has an open transfer", async () => {
    const server = new Server();
    signInAs(server);
    const sender = await device(server, testKeys(), true, "sender-session");
    await enable(sender);
    const first = await device(server, testKeys(), true, "first-session");
    const second = await device(server, testKeys(), true, "second-session");
    const pending = await first.sync.beginVaultTransfer(first.id);
    try {
      await expect(second.sync.beginVaultTransfer(second.id)).rejects.toMatchObject({
        code: "VAULT_TRANSFER_PENDING",
        httpStatus: 409,
        retryAfter: expect.any(Number),
      });
      expect(await pending.collect()).toBe(false);
      await sender.sync.approveVaultTransfer(sender.id, pending.code);
      expect(await pending.collect()).toBe(true);
    } finally {
      pending.close();
    }
  });

  test("rejects a response replaced by the relay", async () => {
    const server = new Server();
    signInAs(server);
    const sender = await device(server, testKeys(), true, "sender-session");
    await enable(sender);
    const recipient = await device(server, testKeys(), true, "recipient-session");
    await recipient.sync.run(recipient.id);
    const pending = await recipient.sync.beginVaultTransfer(recipient.id);
    try {
      await sender.sync.approveVaultTransfer(sender.id, pending.code);
      if (!server.transfer?.sealed) throw new Error("Missing transfer approval");
      server.transfer.sealed = "A".repeat(server.transfer.sealed.length);
      await expect(pending.collect()).rejects.toThrow();
      expect(recipient.sync.encryption(recipient.id).unlocked).toBe(false);
    } finally {
      pending.close();
    }
  });
});

describe("key vault", () => {
  test("a second device takes Home preferences and only initializes missing views", async () => {
    const server = new Server();
    const laptopKeys = testKeys();
    const laptop = await device(server, laptopKeys);
    const view = (compact: boolean) => ({ ...defaultOptions("today"), compact });
    await laptop.workspace.setDefaults({ priority: 2 });
    await laptop.workspace.setQuietHours({ start: "22:00:00", end: "07:00:00" });
    await laptop.workspace.setViewOptions("today", view(true));
    await laptop.sync.run(laptop.id);
    const saved = server.record("settings", "settings");
    const today = server.record("views", "today");
    expect(isEnvelope(saved?.data)).toBe(true);
    expect(isEnvelope(today?.data)).toBe(true);

    const store = new MemoryStore();
    let clock = 20_000;
    const now = () => clock++;
    const workspace = await Workspace.open(store, now, () => `phone-${clock++}`);
    await workspace.setReminderTime("08:00:00");
    await workspace.setViewOptions("today", view(false));
    await workspace.setViewOptions("upcoming", view(true));
    await workspace.setViewOptions("completed", view(true));
    const disconnected = await Sync.open(workspace, store, {}, { now });
    const account = await disconnected.addAccount(
      { name: "Server", url: "https://tasks.example.com", order: 0, kind: "taskies" },
      "token"
    );
    disconnected.stop();
    const keys = testKeys();
    await keys.save(account, JSON.stringify(laptopKeys.read()));

    const sent: Push[] = [];
    let raced = false;
    const taskies = new TaskiesAdapter(async (url, init) => {
      if (new URL(url).pathname === apiRoutes.sync && init?.body) {
        const { push = [] } = JSON.parse(String(init.body)) as { push?: Push[] };
        sent.push(...push);
        if (!raced && push.some(({ id }) => id === "completed")) {
          raced = true;
          await laptop.workspace.setViewOptions("completed", view(false));
          await laptop.sync.run(laptop.id);
        }
      }
      return server.fetch(url, init);
    });
    const sync = await Sync.open(workspace, store, { taskies }, { now, keys });
    try {
      await sync.run(account.id);
      expect(sync.getState().status[account.id]).toMatchObject({ status: "synced" });
      await workspace.setHomeAccount(account.id);
      await sync.run(account.id);
      await laptop.sync.run(laptop.id);

      const seeded = sent.map(({ kind, id, createIfMissing }) => ({ kind, id, createIfMissing }));
      expect(seeded).toHaveLength(2);
      expect(seeded).toEqual(
        expect.arrayContaining([
          { kind: "views", id: "upcoming", createIfMissing: true },
          { kind: "views", id: "completed", createIfMissing: true },
        ])
      );
      expect(raced).toBe(true);
      expect(server.record("settings", "settings")).toEqual(saved);
      expect(server.record("views", "today")).toEqual(today);
      expect(workspace.settings()).toMatchObject({
        homeAccount: account.id,
        defaults: { priority: 2 },
        quietHours: { start: "22:00:00", end: "07:00:00" },
      });
      for (const device of [workspace, laptop.workspace]) {
        expect(device.viewOptions("today")?.compact).toBe(true);
        expect(device.viewOptions("upcoming")?.compact).toBe(true);
        expect(device.viewOptions("completed")?.compact).toBe(false);
      }
      expect(sync.pending(account.id)).toBe(0);
    } finally {
      sync.stop();
      laptop.sync.stop();
    }
  }, 20_000);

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

  test("a hidden vault stops sync until the person confirms", async () => {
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
    expect(unproven(laptop)).toBe(true);
    // A proof the server made up does not do either.
    server.retired = [{ kid: vault?.kid ?? "", epoch: 9, nextKid: "made-up", seal: "made-up" }];
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(server.pushes).toEqual([]);
    expect(laptop.sync.encryption(laptop.id)).toMatchObject({ unlocked: true });

    server.retired = [];
    server.sharing.reset();
    await laptop.sync.confirmEnded(laptop.id);
    expect(status(laptop)).toBe("synced");
    expect(laptop.sync.encryption(laptop.id).access).toBe("server");
    expect(server.vault).toMatchObject({ kid: expect.any(String) });
    expect(server.vault).not.toMatchObject({ kid: vault?.kid });
  }, 20_000);

  test("the server cannot claim to open an account that only this device allows", async () => {
    const server = new Server();
    const laptop = await device(server);
    await laptop.sync.run(laptop.id);
    const opened = structuredClone(server.vault);
    await enable(laptop);
    server.vault = opened;
    server.pushes = [];
    await laptop.workspace.addTask({ title: "Must stay secret", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("error");
    expect(server.pushes).toEqual([]);
  }, 20_000);

  test("starting over deletes what was stored; other devices ask before they follow", async () => {
    const server = new Server();
    const laptop = await device(server);
    const task = await laptop.workspace.addTask({ title: "Lost", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "lost.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("locally available").buffer,
    });
    await enable(laptop);
    const phone = await device(server);
    const kid = server.vault?.kid;
    await phone.sync.startOver(phone.id);
    expect(server.vault?.kid).not.toBe(kid);
    expect(open(server)).toBe("server");
    expect(status(phone)).toBe("synced");

    await laptop.sync.run(laptop.id);
    expect(unproven(laptop)).toBe(true);
    const record = syncKey(laptop.id, "attachments", attachment.id);
    const loadMeta = async () =>
      (await laptop.store.loadDevice()).meta.find(({ id }) => id === record);
    expect((await loadMeta())?.attachmentRecord).toBeDefined();
    // The fake cannot hand over the new key, so the laptop stays locked after it confirms.
    server.closed = true;
    await laptop.sync.confirmEnded(laptop.id);
    expect(status(laptop)).toBe("locked");
    expect(await loadMeta()).toBeUndefined();
    expect(await (await laptop.workspace.blob(attachment.id))?.text()).toBe("locally available");
    expect(laptop.sync.encryption(laptop.id).unlocked).toBe(false);
  }, 20_000);

  test("a displayed recovery key survives a lost activation response; the last key stays", async () => {
    const server = new Server();
    const fetcher = server.fetch;
    let loseResponse = false;
    server.fetch = async (url, init) => {
      const response = await fetcher(url, init);
      if (
        loseResponse &&
        init?.method === "PATCH" &&
        new URL(url).pathname === "/api/auth/vault" &&
        response.ok
      ) {
        loseResponse = false;
        throw new TypeError("Failed to fetch");
      }
      return response;
    };
    const laptop = await device(server);
    await laptop.workspace.addTask({ title: "Recoverable", projectId: "shared" });
    const first = await enable(laptop);
    const before = server.vault;
    const old = before?.slots.filter((slot) => slot.kind === "recovery_key").map((slot) => slot.id);
    const prepared = await laptop.sync.prepareRecoveryKey(laptop.id, old ?? []);
    const second = prepared.recovery;
    expect(second).not.toBe(first);
    expect(server.vault).toEqual(before);
    loseResponse = true;
    await expect(laptop.sync.confirmRecoveryKey(laptop.id, prepared)).rejects.toThrow();
    expect(loseResponse).toBe(false);
    await laptop.sync.confirmRecoveryKey(laptop.id, prepared);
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
  }, 20_000);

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
    expect(server.vault?.epoch).toBe(3);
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
    expect(server.vault?.epoch).toBe(2);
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
    test(`an account only its devices open and ${name} exclude each other`, async () => {
      const server = new Server();
      const laptop = await device(server);
      const input = {
        kind,
        name: "Work",
        url: kind === "davx" ? "" : "https://dav.example.com",
        username: "me",
        order: 1,
      };
      await laptop.sync.run(laptop.id);
      const connected = await laptop.sync.addAccount(input, kind === "davx" ? undefined : "secret");
      await expect(laptop.sync.prepareKey(laptop.id, PASSPHRASE)).rejects.toThrow(
        `Remove the ${name} account Work first`
      );
      await laptop.sync.removeAccount(connected.id, true);
      await enable(laptop);
      await expect(laptop.sync.addAccount(input, "secret")).rejects.toThrow(
        "Only your devices can open Server"
      );
    });
  }

  test("removing the account forgets its key", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const secrets = async () => (await laptop.store.loadDevice()).secrets.map((row) => row.id);
    expect(await secrets()).not.toContain(`e2ee:${laptop.id}`);
    await laptop.sync.removeAccount(laptop.id, true);
    // What it remembers of the vault stays, so the server cannot take it back.
    expect((await secrets()).filter((id) => !id.startsWith("vault-memory:"))).toEqual([]);
  });
});

describe("replacing the key", () => {
  const NEW = "a passphrase for the new key";

  test("confirming a stale sign-in retries the same prepared end-to-end encryption key", async () => {
    const server = new Server();
    const laptop = await device(server);
    const before = structuredClone({ vault: server.vault, sharing: server.sharing.state });
    const made = await laptop.sync.prepareKey(laptop.id, NEW);
    server.reauth = true;
    await confirmed(
      async () => {
        expect({ vault: server.vault, sharing: server.sharing.state }).toEqual(before);
        expect(laptop.sync.hasSecret(laptop.id)).toBe(true);
        server.reauth = false;
      },
      () => laptop.sync.replaceKey(laptop.id, made)
    );
    expect(server.vault?.kid).toBe(made.replacement.keys.kid);
    expect(open(server)).toBe("end_to_end");
  }, 20_000);

  test("rotation rewrites records and keeps the original attachment files", async () => {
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
    expect(server.files.get(attachment.id)).toEqual(before);
    expect(server.uploadedFiles).toBe(1);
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

  test("reopening after a lost sync response uses the server's confirmed file key", async () => {
    const server = new Server();
    const keys = testKeys();
    const laptop = await device(server, keys);
    await enable(laptop);
    const task = await laptop.workspace.addTask({ title: "Attachment retry", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "queued.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("queued file").buffer,
    });
    server.dropAttachmentResponse = true;
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("offline");
    expect(server.uploadedFiles).toBe(0);
    const confirmed = server.record("attachments", attachment.id)?.data;
    if (!isEnvelope(confirmed)) throw new Error("Missing attachment");
    const { key: fileKey } = openRecord(keys.read(), "attachments", attachment.id, confirmed) as {
      key: string;
    };

    const workspace = await Workspace.open(laptop.store);
    const sync = await Sync.open(
      workspace,
      laptop.store,
      { taskies: new TaskiesAdapter(server.fetch) },
      { keys }
    );
    await sync.run(laptop.id, true);
    expect(server.record("attachments", attachment.id)?.data).toEqual(confirmed);
    const stored = server.files.get(attachment.id);
    if (!stored) throw new Error("Missing file");
    const opened = await openFile(
      importFileKey(fileKey),
      attachment.id,
      new Blob([stored.slice()])
    );
    expect(await opened.text()).toBe("queued file");
    expect(server.uploadedFiles).toBe(1);
  });

  test("a pending upload resumes after a restart and another device rotates the key", async () => {
    const server = new Server();
    const keys = testKeys();
    const laptop = await device(server, keys);
    await enable(laptop);
    const task = await laptop.workspace.addTask({ title: "Pending file", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "queued.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("queued file").buffer,
    });
    server.breaks = { path: "/api/v1/attachments", after: 0 };
    await laptop.sync.run(laptop.id);
    expect(status(laptop)).toBe("offline");
    expect(server.record("attachments", attachment.id)).toBeDefined();
    expect(server.uploadedFiles).toBe(0);

    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await replace(phone, NEW);
    expect(server.uploadedFiles).toBe(0);

    const workspace = await Workspace.open(laptop.store);
    const sync = await Sync.open(
      workspace,
      laptop.store,
      { taskies: new TaskiesAdapter(server.fetch) },
      { keys }
    );
    await sync.unlock(laptop.id, NEW);
    expect(server.uploadedFiles).toBe(1);

    expect(await (await phone.sync.download(attachment.id))?.text()).toBe("queued file");
  }, 20_000);

  test("undo restores a synced attachment after rotation when its file is only on the server", async () => {
    const server = new Server();
    const laptop = await device(server);
    await enable(laptop);
    const task = await laptop.workspace.addTask({
      title: "Attachment to keep",
      projectId: "shared",
    });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "keep.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("keep this file").buffer,
    });
    await laptop.sync.run(laptop.id);
    const stored = server.files.get(attachment.id);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(await phone.workspace.blob(attachment.id)).toBeUndefined();

    await phone.workspace.deleteAttachment(attachment.id);
    await phone.sync.run(phone.id);
    expect(server.record("attachments", attachment.id)?.data).toBeNull();
    await replace(phone, NEW);
    await phone.workspace.undo();
    await phone.sync.run(phone.id);

    expect(await (await phone.sync.download(attachment.id))?.text()).toBe("keep this file");
    expect(server.files.get(attachment.id)).toEqual(stored);
    expect(server.uploadedFiles).toBe(1);
  }, 20_000);

  test("starting over lets an undone attachment upload from its local file with a fresh key", async () => {
    const server = new Server();
    const keys = testKeys();
    const laptop = await device(server, keys);
    await enable(laptop);
    const task = await laptop.workspace.addTask({ title: "Keep locally", projectId: "shared" });
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "redo.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("local copy").buffer,
    });
    await laptop.sync.run(laptop.id);
    const fileKey = () => {
      const record = server.record("attachments", attachment.id)?.data;
      if (!isEnvelope(record)) throw new Error("Missing attachment");
      return (openRecord(keys.read(), "attachments", attachment.id, record) as { key: string }).key;
    };
    const first = fileKey();
    expect(first).toBeDefined();
    await laptop.workspace.deleteAttachment(attachment.id);
    await laptop.sync.run(laptop.id);

    await laptop.sync.startOver(laptop.id);
    await laptop.workspace.undo();
    await laptop.workspace.updateTask(task.id, { title: "Restore on the server" });
    await laptop.sync.run(laptop.id);

    expect(status(laptop)).toBe("synced");
    expect(server.files.get(attachment.id)).toBeDefined();
    expect(fileKey()).toBeDefined();
    expect(fileKey()).not.toEqual(first);
    expect(server.uploadedFiles).toBe(2);
    expect(await (await laptop.sync.download(attachment.id, { cache: false }))?.text()).toBe(
      "local copy"
    );
  }, 20_000);

  test("an attachment without a file key is rejected before download", async () => {
    const server = new Server();
    const keys = testKeys();
    const laptop = await device(server, keys);
    await enable(laptop);
    const task = await laptop.workspace.addTask({ title: "Missing file key", projectId: "shared" });
    const bytes = new TextEncoder().encode("old file").buffer;
    const attachment = await laptop.workspace.addAttachment(task.id, {
      name: "missing.txt",
      type: "text/plain",
      bytes,
    });
    await laptop.sync.run(laptop.id);
    const record = server.record("attachments", attachment.id);
    if (!record) throw new Error("Missing attachment");
    record.data = sealRecord(keys.read(), "attachments", attachment.id, attachment);
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(phone.workspace.snapshot().attachments).toEqual([]);
    expect(server.uploadedFiles).toBe(1);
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
    await (await phone.sync.groups(phone.id)).ensureOwnedLists([crypto.randomUUID()]);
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
    await phone.sync.unlock(phone.id, NEW);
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

  test("a replaced account key takes the private lists along", async () => {
    const server = new Server();
    const laptop = await device(server);
    const list = await laptop.workspace.addProject({ name: "Private", account: laptop.id });
    const task = await laptop.workspace.addTask({ title: "Keep this task", projectId: list.id });
    await enable(laptop);
    const group = listGroup(server.sharing.user, list.id);
    const kid = server.sharing.kid(group);
    expect(kid).toBeTruthy();

    const next = "another passphrase to keep the list";
    await replace(laptop, next);
    expect(server.sharing.kid(group)).toBeTruthy();
    const phone = await device(server);
    await phone.sync.unlock(phone.id, next);
    expect(phone.workspace.task(task.id)?.title).toBe("Keep this task");
    expect(status(phone)).toBe("synced");
  }, 35_000);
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
    const keys = testKeys();
    const laptop = await device(server, keys);
    const task = await laptop.workspace.addTask({ title: "Genuine", projectId: "shared" });
    await enable(laptop);
    const lost = keys.read();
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

  const NEW_PASSPHRASE = "a passphrase for the new key";

  test("an unlocked device can open its stored list keys after restarting offline", async () => {
    const server = new Server();
    const keys = testKeys();
    const laptop = await device(live(server), keys);
    await enable(laptop);
    const group = listGroup(server.sharing.user, "shared");
    const kid = (await laptop.sync.groups(laptop.id)).writing(group).kid;

    laptop.sync.stop();
    const fetch = server.fetch;
    server.fetch = async () => {
      throw new TypeError("network");
    };
    try {
      const reopened = await restart(laptop, live(server), keys);
      const groups = await reopened.sync.groups(reopened.id, true);
      expect(groups.groupKey(group, kid).kid).toBe(kid);
      expect(() => groups.writing(group)).toThrow("cannot be reached");
      await expect(groups.ensureOwnedLists(["new-list"])).rejects.toThrow("cannot be reached");
    } finally {
      server.fetch = fetch;
    }
  }, 25_000);

  test("closing server access preserves the checked group ring if sync is interrupted", async () => {
    const server = new Server();
    const keys = testKeys();
    const laptop = await device(live(server), keys);
    const group = listGroup(server.sharing.user, "shared");
    await laptop.sync.run(laptop.id);
    const groupKey = (await laptop.sync.groups(laptop.id)).writing(group).kid;

    const fetch = server.fetch;
    let rotated = false;
    server.fetch = async (url, init) => {
      const { pathname } = new URL(url);
      if (rotated && pathname === "/api/auth/sharing/groups") {
        return refusal(503, "SHARING_UNAVAILABLE");
      }
      const response = await fetch(url, init);
      if (pathname === "/api/auth/vault/rotate" && response.ok) rotated = true;
      return response;
    };

    await enable(laptop);
    const saved = readState(laptop.sync.account(laptop.id)?.state);
    expect(open(server)).toBe("end_to_end");
    expect(saved.ring).toBeDefined();
    const sharing = server.sharing.state;
    if (!sharing) throw new Error("Missing sharing state after rotation");
    const ring = ListKeys.open(
      keys.read(),
      server.sharing.user,
      "end_to_end",
      sharing,
      0,
      saved.ring
    );
    try {
      expect(ring.key(group, groupKey).kid).toBe(groupKey);
    } finally {
      ring.free();
    }
  }, 25_000);

  test("a sharing outage leaves account key rotation pending until the list can be read", async () => {
    const server = new Server();
    const laptop = await device(live(server));
    const list = await laptop.workspace.addProject({ name: "Private", account: laptop.id });
    const label = await laptop.workspace.addLabel("owner-only");
    const task = await laptop.workspace.addTask({
      title: "Keep this task",
      projectId: list.id,
      labels: [label.id],
    });
    await enable(laptop);
    const original = sharedTask(server, task.id);

    const fetch = server.fetch;
    let rotated = false;
    server.fetch = async (url, init) => {
      const { pathname } = new URL(url);
      if (rotated && pathname === "/api/auth/sharing/groups") {
        return refusal(503, "SHARING_UNAVAILABLE");
      }
      const response = await fetch(url, init);
      if (pathname === "/api/auth/vault/rotate" && response.ok) rotated = true;
      return response;
    };
    await replace(laptop, NEW_PASSPHRASE);
    const pending = readState(laptop.sync.account(laptop.id)?.state);
    expect(pending.form).not.toBe(pending.vault);
    expect(sharedTask(server, task.id).data).toEqual(original.data);

    server.fetch = fetch;
    const reopened = await restart(laptop, live(server));
    await reopened.sync.unlock(reopened.id, NEW_PASSPHRASE);
    expect(reopened.workspace.task(task.id)?.title).toBe("Keep this task");
    expect(sharedTask(server, task.id).data.own?.kid).toBe(server.vault?.kid);
    expect(reopened.sync.encryption(reopened.id).pending).toBe(false);
  }, 35_000);

  test("a restored database recovers only absent confirmed tasks", async () => {
    const server = new Server();
    const laptop = await device(server);
    const { workspace, sync, id } = laptop;
    const list = await workspace.addProject({ name: "Owned", account: id });
    const add = (title: string) => workspace.addTask({ title, projectId: list.id });
    const survivor = await add("Original");
    const deleted = await add("Deleted");
    await sync.run(id);
    await workspace.updateTask(survivor.id, { title: "Surviving edit" });
    await workspace.deleteTask(deleted.id);
    await sync.run(id);
    const restored = structuredClone(server.records);
    const position = server.seq;
    expect(server.record("tasks", deleted.id)?.data).toBeNull();

    await workspace.undo();
    const orphan = await workspace.addAttachment(deleted.id, {
      name: "after-undo.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("belongs to the deleted task").buffer,
    });
    await workspace.updateTask(survivor.id, { title: "Later edit" });
    const missing = await add("Confirmed after backup");
    await sync.run(id);
    expect(sync.pending(id)).toBe(0);
    expect(server.record("tasks", deleted.id)?.data).toBeTruthy();
    expect(server.record("attachments", orphan.id)?.data).toBeTruthy();
    expect(server.files.delete(orphan.id)).toBe(true);
    const confirmed = server.record("tasks", missing.id);
    expect(confirmed?.data).toBeTruthy();
    expect(readState(sync.account(id)?.state).ring).toBeTruthy();

    server.records = structuredClone(restored);
    server.seq = position;
    server.pushes = [];
    server.sharing.history = crypto.randomUUID();
    await sync.run(id);
    await sync.run(id);
    expect(status(laptop)).toBe("synced");
    expect(server.record("tasks", survivor.id)).toEqual(restored.get(`tasks|${survivor.id}`));
    expect(server.record("tasks", deleted.id)?.data).toBeNull();
    expect(server.pushes.some((row) => row.id === orphan.id && row.data !== null)).toBe(false);
    expect(server.files.has(orphan.id)).toBe(false);
    expect(workspace.task(survivor.id)?.title).toBe("Surviving edit");
    expect(server.record("tasks", missing.id)?.data).toBeTruthy();
    expect(sync.pending(id)).toBe(0);
  });

  async function restoreWithAttachment() {
    const server = new Server();
    const keys = testKeys();
    const laptop = await device(server, keys);
    const { workspace, sync, id } = laptop;
    const list = await workspace.addProject({ name: "Owned", account: id });
    await sync.run(id);
    const backup = structuredClone({ records: server.records, seq: server.seq });

    const parent = await workspace.addTask({ title: "Parent", projectId: list.id });
    const child = await workspace.addTask({
      title: "Child",
      projectId: list.id,
      parentId: parent.id,
    });
    const file = await workspace.addAttachment(child.id, {
      name: "retained.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("retained bytes").buffer,
    });
    await sync.run(id);
    expect(sync.pending(id)).toBe(0);
    expect(server.uploadedFiles).toBe(1);
    expect(server.files.has(file.id)).toBe(true);

    server.records = backup.records;
    server.seq = backup.seq;
    server.sharing.history = crypto.randomUUID();
    server.files.clear();
    server.pushes = [];
    return { server, laptop, keys, parent, child, file };
  }

  test("a restored file resumes after losing the record receipt and restarting", async () => {
    const { server, laptop, keys, parent, child, file } = await restoreWithAttachment();
    const { sync, id } = laptop;
    server.dropAttachmentResponse = true;
    await sync.run(id);
    expect(status(laptop)).toBe("offline");
    expect(server.files.has(file.id)).toBe(false);
    expect(
      server.pushes.filter((row) => row.kind === "tasks" || row.kind === "attachments")
    ).toMatchObject([
      { id: parent.id, base: null, createIfMissing: true },
      { id: child.id, base: null, createIfMissing: true },
      { id: file.id, base: null, createIfMissing: true },
    ]);
    const confirmed = server.record("attachments", file.id);
    expect(confirmed?.data).toBeTruthy();
    expect(readState(sync.account(id)?.state)).toMatchObject({ databaseRestoreFiles: [file.id] });

    sync.stop();
    const reopened = await restart(laptop, server, keys);
    expect(status(reopened)).toBe("synced");
    expect(server.record("attachments", file.id)).toEqual(confirmed);
    expect(server.uploadedFiles).toBe(2);
    expect(await (await reopened.sync.download(file.id, { cache: false }))?.text()).toBe(
      "retained bytes"
    );
    expect(readState(reopened.sync.account(id)?.state)).not.toHaveProperty("databaseRestoreFiles");
    await reopened.sync.run(id);
    expect(server.uploadedFiles).toBe(2);
  });

  test("a restored attachment waits until its local file is available", async () => {
    const { server, laptop, file } = await restoreWithAttachment();
    const { workspace, store, sync, id } = laptop;
    const bytes = await workspace.blob(file.id);
    if (!bytes) throw new Error("Missing test file");
    await store.deleteBlobs([file.id]);
    await sync.run(id);
    expect(server.record("attachments", file.id)).toBeUndefined();
    expect(workspace.snapshot().attachments).toContainEqual(file);
    expect(server.uploadedFiles).toBe(1);

    await store.putBlob({ id: file.id, bytes });
    await sync.run(id);
    expect(status(laptop)).toBe("synced");
    expect(server.record("attachments", file.id)?.data).toBeTruthy();
    expect(server.uploadedFiles).toBe(2);
    expect(await (await sync.download(file.id, { cache: false }))?.text()).toBe("retained bytes");
  });

  test("an older server state stops an account that only its devices can open", async () => {
    const server = new Server();
    const laptop = await device(server);
    const list = await laptop.workspace.addProject({ name: "Private", account: laptop.id });
    const task = await laptop.workspace.addTask({ title: "Keep this task", projectId: list.id });
    await enable(laptop);
    expect(readState(laptop.sync.account(laptop.id)?.state).ring).toBeTruthy();

    server.sharing.history = crypto.randomUUID();
    const pushes = server.pushes.length;
    await laptop.sync.run(laptop.id);
    expect(unproven(laptop)).toBe(true);
    expect(laptop.workspace.task(task.id)?.title).toBe("Keep this task");
    expect(server.pushes).toHaveLength(pushes);
  }, 25_000);

  function sharedTask(server: Server, id: string) {
    const row = server.record("tasks", id);
    if (!row || !isShared(row.data)) throw new Error("Missing shared task");
    return { ...row, data: row.data };
  }

  async function sharedList() {
    const server = new Server();
    const laptop = await device(live(server));
    await laptop.workspace.renameProject("shared", "Shared Test List");
    await enable(laptop);
    const group = listGroup(server.sharing.user, "shared");
    const peer = crypto.randomUUID();
    const { vault } = createVault(peer, serverPublicKey(), 1);
    server.sharing.people.set(peer, { publicKey: vault.sharing.publicKey, open: false });
    const groups = await laptop.sync.groups(laptop.id);
    const person = await groups.person(peer);
    if (!person) throw new Error("Missing sharing account");
    await groups.accept(person, true);
    await groups.admit(group, peer);
    server.sharePeople = [peer];
    await laptop.sync.run(laptop.id);
    return { server, laptop };
  }

  test("only my devices recovers a missing task after confirmation and unlock", async () => {
    const { server, laptop } = await sharedList();
    const { sync, workspace, id } = laptop;
    const list = await workspace.addProject({ name: "Mine", account: id });
    await sync.run(id);
    const group = listGroup(server.sharing.user, "shared");
    const [peer] = server.sharePeople;
    const people = async () =>
      (await sync.groups(id)).group(group)?.people.map(({ account }) => account);
    expect(await people()).toContain(peer);
    const backup = structuredClone({
      records: server.records,
      seq: server.seq,
      sharing: server.sharing,
    });

    // The backup still includes somebody the owner removed afterwards.
    server.sharePeople = [];
    await sync.run(id);
    expect(await people()).not.toContain(peer);
    const task = await workspace.addTask({ title: "After the backup", projectId: list.id });
    await sync.run(id);
    expect(sync.pending(id)).toBe(0);
    expect(server.record("tasks", task.id)?.data).toBeTruthy();

    server.records = backup.records;
    server.seq = backup.seq;
    Object.assign(server.sharing, backup.sharing);
    server.sharing.history = crypto.randomUUID();
    server.sharePeople = [peer];
    server.pushes = [];
    await sync.run(id);
    expect(sync.getState().status[id]).toMatchObject({ unproven: true, databaseRestored: true });
    expect(workspace.task(task.id)?.title).toBe(task.title);
    expect(server.record("tasks", task.id)).toBeUndefined();
    expect(server.pushes).toEqual([]);

    await sync.confirmEnded(id);
    expect(status(laptop)).toBe("locked");
    expect(server.pushes).toEqual([]);
    await sync.unlock(id, PASSPHRASE);
    await sync.run(id);
    expect(status(laptop)).toBe("synced");
    expect(await people()).toContain(peer);
    const review = readState(sync.account(id)?.state).restoreReview;
    expect(review?.find(({ list }) => list === "shared")?.members).toContain(peer);
    expect(server.record("tasks", task.id)?.data).toBeTruthy();
    expect(server.pushes.filter((row) => row.kind === "tasks" && row.id === task.id)).toHaveLength(
      1
    );
    expect(sync.pending(id)).toBe(0);
    await sync.dismissRestoreReview(id);
    await sync.run(id);
    expect(readState(sync.account(id)?.state).restoreReview).toBeUndefined();
  }, 40_000);

  async function rotateSharedList() {
    const { server, laptop } = await sharedList();
    const label = await laptop.workspace.addLabel("owner-only");
    const task = await laptop.workspace.addTask({
      title: "Original title",
      projectId: "shared",
      labels: [label.id],
    });
    await laptop.sync.run(laptop.id);
    const group = sharedTask(server, task.id).data.group;
    const oldKid = server.sharing.kid(group);
    await replace(laptop, NEW_PASSPHRASE);
    const historical = sharedTask(server, task.id);
    const kid = server.sharing.kid(group);
    expect(kid).toBeDefined();
    expect(kid).not.toEqual(oldKid);
    expect(historical.data.shared.kid).toBe(oldKid);
    expect(historical.data.own?.kid).toBe(server.vault?.kid);
    return { server, laptop, task, historical, kid };
  }

  test("an old record that comes again is taken without a warning", async () => {
    const { server, laptop, task, historical } = await rotateSharedList();
    await laptop.sync.run(laptop.id);
    const replay = { ...historical, seq: ++server.seq };
    server.records.set(`tasks|${task.id}`, replay);
    const pushed = server.pushes.length;

    await laptop.sync.run(laptop.id);
    expect(titles(laptop)).toEqual(["Original title"]);
    expect(laptop.sync.getState().status[laptop.id]?.message).toBeUndefined();
    const { meta } = await laptop.store.loadDevice();
    expect(meta.find((row) => row.id === syncKey(laptop.id, "tasks", task.id))?.seq).toBe(
      replay.seq
    );
    expect(server.pushes).toHaveLength(pushed);
  }, 20_000);

  test("changes and tasks missing locally under a replaced list key are refused", async () => {
    const { server, laptop, task, historical } = await rotateSharedList();
    await laptop.sync.run(laptop.id);
    await laptop.workspace.updateTask(task.id, { title: "Current title" });
    await laptop.sync.run(laptop.id);
    const current = sharedTask(server, task.id);

    server.records.set(`tasks|${task.id}`, { ...historical, seq: ++server.seq });
    const pushed = server.pushes.length;
    await laptop.sync.run(laptop.id);
    expect(titles(laptop)).toEqual(["Current title"]);
    expect(laptop.sync.getState().status[laptop.id]?.message).toContain(
      "under a key that was replaced was refused"
    );
    const { meta } = await laptop.store.loadDevice();
    expect(meta.find((row) => row.id === syncKey(laptop.id, "tasks", task.id))?.seq).toBe(
      current.seq
    );
    expect(server.pushes).toHaveLength(pushed);

    await laptop.workspace.deleteTask(task.id);
    await laptop.sync.run(laptop.id);
    server.records.set(`tasks|${task.id}`, { ...historical, seq: ++server.seq });
    const afterDelete = server.pushes.length;

    await laptop.sync.run(laptop.id);
    expect(titles(laptop)).toEqual([]);
    expect(laptop.sync.getState().status[laptop.id]?.message).toContain(
      "under a key that was replaced was refused"
    );
    expect(server.pushes).toHaveLength(afterDelete);
  }, 20_000);

  test("the first complete sync after a new list key takes older records", async () => {
    const { server, laptop } = await sharedList();
    const project = server.record("projects", "shared");
    if (!project || !isShared(project.data)) throw new Error("Missing shared list");
    const { group, shared } = project.data;
    const phone = await device(server);
    await phone.sync.unlock(phone.id, PASSPHRASE);
    await phone.sync.run(phone.id);
    const state = () => readState(phone.sync.account(phone.id)?.state);
    expect(state().ring).toBeTruthy();

    await laptop.workspace.addTask({ title: "Added before rotation", projectId: "shared" });
    await laptop.sync.run(laptop.id);
    await replace(laptop, NEW_PASSPHRASE);
    expect(server.sharing.kid(group)).not.toBe(shared.kid);

    server.breaks = { path: "/api/v1/sync", after: 0 };
    await phone.sync.unlock(phone.id, NEW_PASSPHRASE);
    expect(status(phone)).toBe("offline");
    expect(state().ring).toBeTruthy();
    expect(titles(phone)).toEqual([]);

    await phone.sync.run(phone.id);
    expect(titles(phone)).toEqual(["Added before rotation"]);
    expect(phone.sync.getState().status[phone.id]?.message).toBeUndefined();
    expect(state().ring).toBeTruthy();
  }, 20_000);

  test("a conflict with a refused historical record leaves the edit queued", async () => {
    const { server, laptop, task, historical } = await rotateSharedList();
    await laptop.sync.run(laptop.id);
    const edit = await laptop.workspace.updateTask(task.id, { title: "Pending edit" });
    server.records.set(`tasks|${task.id}`, {
      ...historical,
      seq: ++server.seq,
      updatedAt: edit.updatedAt + 1,
    });

    const pushed = server.pushes.length;
    await laptop.sync.run(laptop.id);
    expect(server.pushes.slice(pushed)).toEqual([
      expect.objectContaining({ kind: "tasks", id: task.id }),
    ]);
    expect(titles(laptop)).toEqual(["Pending edit"]);
    expect(laptop.sync.getState().status[laptop.id]?.message).toContain(
      "under a key that was replaced was refused"
    );
    const { outbox } = await laptop.store.loadDevice();
    expect(outbox.find((row) => row.id === syncKey(laptop.id, "tasks", task.id))).toBeDefined();
    expect(readState(laptop.sync.account(laptop.id)?.state).cursor).toBe(server.seq);
  }, 20_000);

  test("a new device reads records under old list keys", async () => {
    const { server, laptop, historical } = await rotateSharedList();
    await laptop.sync.run(laptop.id);
    const phone = await device(server);
    const pushed = server.pushes.length;

    await phone.sync.unlock(phone.id, NEW_PASSPHRASE);
    expect(titles(phone)).toEqual(["Original title"]);
    expect(phone.sync.getState().status[phone.id]?.message).toBeUndefined();
    expect(sharedTask(server, historical.id)).toEqual(historical);
    expect(server.pushes).toHaveLength(pushed);
  }, 20_000);

  test("a restored record under an old list key is written again", async () => {
    const { server, laptop, task, historical, kid } = await rotateSharedList();
    await laptop.sync.run(laptop.id);
    const phone = await device(live(server));
    await phone.sync.unlock(phone.id, NEW_PASSPHRASE);
    await phone.sync.run(phone.id);
    expect(titles(phone)).toEqual(["Original title"]);

    await laptop.workspace.updateTask(task.id, { title: "Current title" });
    await laptop.sync.run(laptop.id);
    const honest = server.fetch;
    lying(server, (answer) => {
      if (!Array.isArray(answer.pull) || !answer.pull.some((row) => row.id === task.id)) return;
      const seq = ++server.seq;
      answer.pull.push({ ...historical, seq });
      answer.cursor = seq;
    });
    await phone.sync.run(phone.id);
    server.fetch = honest;
    expect(titles(phone)).toEqual(["Current title"]);
    expect(phone.sync.getState().status[phone.id]?.message).toContain(
      "under a key that was replaced was refused"
    );

    server.records.set(`tasks|${task.id}`, { ...historical, seq: ++server.seq });
    await phone.sync.run(phone.id);
    expect(titles(phone)).toEqual(["Current title"]);

    const fetch = server.fetch;
    server.fetch = async (url, init) =>
      new URL(url).pathname === "/api/auth/sharing/groups" && init?.method === "GET"
        ? refusal(503, "SHARING_UNAVAILABLE")
        : fetch(url, init);
    const label = await laptop.workspace.addLabel("Unrelated");
    await laptop.sync.readRestored(laptop.id);
    expect(titles(laptop)).toEqual(["Current title"]);
    expect(sharedTask(server, task.id).data.shared.kid).toBe(historical.data.shared.kid);
    expect(server.record("labels", label.id)?.data).toMatchObject({ kid: server.vault?.kid });
    expect(readState(laptop.sync.account(laptop.id)?.state)).toMatchObject({ restored: true });

    server.fetch = fetch;
    const reopened = await restart(laptop, live(server));
    expect(readState(reopened.sync.account(reopened.id)?.state)).toMatchObject({ restored: true });
    await reopened.sync.unlock(reopened.id, NEW_PASSPHRASE);
    expect(titles(reopened)).toEqual(["Original title"]);
    expect(sharedTask(server, task.id).data.shared.kid).toBe(kid);
    expect(readState(reopened.sync.account(reopened.id)?.state)).not.toHaveProperty("restored");

    await phone.sync.run(phone.id);
    expect(titles(phone)).toEqual(["Original title"]);
    expect(phone.sync.getState().status[phone.id]?.message).toBeUndefined();
  }, 40_000);

  test("a list of the account cannot become somebody else's", async () => {
    const server = new Server();
    const laptop = await device(server);
    const project = await laptop.workspace.addProject({ name: "Private", account: laptop.id });
    const task = await laptop.workspace.addTask({ title: "Mine", projectId: project.id });
    await enable(laptop);
    await laptop.workspace.renameProject(project.id, "Private List");
    await laptop.sync.run(laptop.id);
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
    expect(row?.data).toMatchObject({
      group: listGroup(server.sharing.user, project.id),
      list: project.id,
    });
    expect(titles(phone)).toEqual(["Mine on the phone"]);
  }, 20_000);
});

describe("where the key stays", () => {
  afterEach(() => {
    rstest.unstubAllGlobals();
  });

  async function browserDevice(server: Server) {
    rstest.stubGlobal("indexedDB", new IDBFactory());
    signInAs(server);
    return device(server, undefined, true);
  }

  test("a browser keeps it across reloads until the person signs out", async () => {
    const server = new Server();
    const laptop = await browserDevice(server);
    await enable(laptop);
    const again = await restart(laptop, server);
    expect(status(again)).toBe("synced");
    expect(again.sync.encryption(again.id)).toMatchObject({ unlocked: true });
    const signedOut = new Promise<void>((resolve) => {
      const unsubscribe = laptop.sync.subscribe(() => {
        if (status(laptop) !== "signedOut") return;
        unsubscribe();
        resolve();
      });
    });
    await again.sync.setSecret(again.id, undefined);
    await signedOut;
    expect(laptop.sync.encryption(laptop.id).unlocked).toBe(false);
    const rows = (await again.store.loadDevice()).secrets.map((row) => row.id);
    expect(rows).not.toContain(`e2ee:${again.id}`);
  }, 20_000);

  test("a server-ended session forgets its key before the next start", async () => {
    const server = new Server();
    const laptop = await browserDevice(server);
    await enable(laptop);
    expect((await laptop.store.loadDevice()).secrets.map((row) => row.id)).not.toContain(
      `e2ee:${laptop.id}`
    );
    server.fetch = async () => refusal(401, "UNAUTHORIZED");
    // Open a second instance whose adapter uses the new response.
    const again = await restart(laptop, server);
    expect(status(again)).toBe("signedOut");
    expect(again.sync.hasSecret(again.id)).toBe(false);
    expect(again.sync.encryption(again.id).unlocked).toBe(false);
    laptop.sync.stop();
    again.sync.stop();
  }, 20_000);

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
    expect(JSON.stringify(await laptop.store.loadDevice())).not.toContain('"key"');
    const again = await restart(laptop, server, vault);
    expect(status(again)).toBe("synced");
    await again.sync.removeAccount(again.id, true);
    expect(entries.size).toBe(0);

    const refuse = async () => Promise.reject(new Error("no secret service"));
    const phone = await device(server, { load: refuse, save: refuse, remove: refuse });
    await phone.sync.unlock(phone.id, PASSPHRASE);
    expect(status(phone)).toBe("synced");
    expect(JSON.stringify(await phone.store.loadDevice())).not.toContain('"key"');
  });
});
