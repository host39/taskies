import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Account } from "@taskies/wasm";
import {
  type CreatedKeyring,
  createKeyring,
  createVault,
  disableKeyring,
  type Envelope,
  isEnvelope,
  keyringOff,
  type NewVault,
  openRecord,
  sealRecord,
  type VaultHeader,
  type VaultKeys,
} from "@taskies/wasm/crypto";
import { emptySnapshot, syncKey } from "@web/store/types";
import { readState, same, TaskiesAdapter } from "@web/sync/taskies";
import { type Outgoing, type RunInput, SyncError } from "@web/sync/types";
import { loadTestCrypto, loadTestDomain } from "@web/testing/domain";

let ring: CreatedKeyring;
let vault: { header: VaultHeader; keys: VaultKeys };

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
  ring = createKeyring("correct horse battery", 100);
  const created = createVault("correct horse battery", 1);
  vault = { header: { ...created.vault, epoch: 1 }, keys: created.keys };
});

const ACCOUNT: Account = {
  id: "a1",
  kind: "taskies",
  name: "Server",
  url: "https://tasks.example.com/",
  username: "",
  state: { cursor: 40 },
  order: 0,
  createdAt: 1,
  updatedAt: 1,
};

type Call = { url: string; init: RequestInit; body: { cursor?: number; push?: unknown[] } };

/** The key vault routes of a fake server: the header it holds, and what creating one answers. */
type FakeVault = {
  header?: VaultHeader;
  create?: (body: NewVault) => Response;
  requests?: { method: string; body: unknown }[];
};

/** A fetch that answers each sync call with the next response, and vault calls from `vault`. */
function server(...responses: (Response | Error)[]) {
  return withVault({}, ...responses);
}

function withVault(vault: FakeVault, ...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    if (new URL(url).pathname.startsWith("/api/auth/vault")) {
      const method = init.method ?? "GET";
      const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
      vault.requests?.push({ method, body });
      if (method === "GET") {
        return vault.header
          ? json({ data: vault.header })
          : json({ error: "No vault", code: "VAULT_MISSING" }, 404);
      }
      if (method === "POST" && vault.create) return vault.create(body as NewVault);
      return json({ error: "Not found", code: "ENTITY_NOT_FOUND" }, 404);
    }
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    const next = responses.shift();
    if (!next || next instanceof Error) throw next ?? new Error("no response");
    return next;
  };
  return { calls, adapter: new TaskiesAdapter(fetcher) };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sync(body: Partial<Record<string, unknown>> = {}): Response {
  return json({ cursor: 40, accepted: [], rejected: [], pull: [], more: false, ...body });
}

function change(kind: "tasks" | "labels", id: string, data: object | null): Outgoing {
  return {
    entry: { id: syncKey("a1", kind, id), account: "a1", kind, record: id, version: 1 },
    data: data ? { id, ...data } : null,
  };
}

function input(changes: Outgoing[], meta: [string, number][] = []): RunInput {
  return {
    account: ACCOUNT,
    secret: "tok",
    changes,
    meta: new Map(meta),
    snapshot: emptySnapshot(),
    now: 5_000,
  };
}

describe("Taskies adapter", () => {
  test("pushes with base seqs and stores accepted seqs", async () => {
    const { calls, adapter } = server(
      sync(),
      sync({ cursor: 41, accepted: [{ kind: "tasks", id: "t1", seq: 41 }] })
    );
    const output = await adapter.run(
      input(
        [change("tasks", "t1", { title: "A", updatedAt: 9 }), change("labels", "l1", null)],
        [[syncKey("a1", "tasks", "t1"), 12]]
      )
    );
    expect(calls[0]?.url).toBe("https://tasks.example.com/api/v1/sync");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer tok");
    // It pulls first: encryption may have been turned on since the last run.
    expect(calls[0]?.body).toEqual({ cursor: 40 });
    expect(calls[1]?.body).toEqual({
      cursor: 40,
      push: [
        {
          kind: "tasks",
          id: "t1",
          data: { id: "t1", title: "A", updatedAt: 9 },
          updatedAt: 9,
          base: 12,
        },
        { kind: "labels", id: "l1", data: null, updatedAt: 5_000, base: null },
      ],
    });
    expect(output.state).toEqual({ cursor: 41 });
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
    expect(output.meta).toEqual([{ id: syncKey("a1", "tasks", "t1"), seq: 41 }]);
  });

  test("a conflict stores the server's copy; an invalid change is dropped with a warning", async () => {
    const current = { id: "t1", title: "Theirs", updatedAt: 20 };
    const { adapter } = server(
      sync(),
      sync({
        rejected: [
          {
            kind: "tasks",
            id: "t1",
            reason: "conflict",
            current: { data: current, seq: 39, updatedAt: 20 },
          },
          { kind: "labels", id: "l1", reason: "invalid", message: "name: must not be empty" },
        ],
      })
    );
    const output = await adapter.run(
      input([change("tasks", "t1", { title: "Mine" }), change("labels", "l1", { name: "" })])
    );
    expect(output.remote.tasks?.put).toEqual([current]);
    expect(output.meta).toEqual([{ id: syncKey("a1", "tasks", "t1"), seq: 39 }]);
    expect(output.done.sort()).toEqual(
      [syncKey("a1", "labels", "l1"), syncKey("a1", "tasks", "t1")].sort()
    );
    expect(output.warnings[0]).toContain("name: must not be empty");
  });

  test("pages while more is true; its own accepted records come back as no-ops", async () => {
    const mine = { id: "t1", title: "Mine", updatedAt: 9 };
    const { calls, adapter } = server(
      sync(),
      sync({
        cursor: 45,
        accepted: [{ kind: "tasks", id: "t1", seq: 50 }],
        pull: [
          { kind: "projects", id: "p1", data: { id: "p1", name: "P" }, seq: 45, updatedAt: 1 },
        ],
        more: true,
      }),
      sync({
        cursor: 50,
        pull: [
          { kind: "tasks", id: "t2", data: null, seq: 49, updatedAt: 2 },
          {
            kind: "tasks",
            id: "t1",
            data: { updatedAt: 9, title: "Mine", id: "t1" },
            seq: 50,
            updatedAt: 9,
          },
        ],
      })
    );
    const output = await adapter.run(input([change("tasks", "t1", mine)]));
    expect(calls).toHaveLength(3);
    expect(calls[2]?.body).toEqual({ cursor: 45 });
    expect(output.state).toEqual({ cursor: 50 });
    expect(output.remote.projects?.put?.map((row) => row.id)).toEqual(["p1"]);
    expect(output.remote.tasks).toEqual({ delete: ["t2"] });
    expect(output.meta).toContainEqual({ id: syncKey("a1", "tasks", "t1"), seq: 50 });
  });

  test("batches pushes at 500", async () => {
    const changes = Array.from({ length: 501 }, (_, index) =>
      change("tasks", `t${index}`, { title: "x" })
    );
    const { calls, adapter } = server(sync(), sync(), sync());
    await adapter.run(input(changes));
    expect(calls.map((call) => call.body.push?.length)).toEqual([undefined, 500, 1]);
  });

  test("a 401 signs the account out", async () => {
    const { adapter } = server(json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401));
    await expect(adapter.run(input([]))).rejects.toMatchObject({ status: "signedOut" });
  });

  test("a 429 waits as long as Retry-After says", async () => {
    const { adapter } = server(
      json({ error: "Too many requests", code: "RATE_LIMITED" }, 429, { "retry-after": "12" })
    );
    const error = await adapter.run(input([])).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SyncError);
    expect(error).toMatchObject({ status: "error", retryAfter: 12_000 });
  });

  test("an unreachable server is offline; without a token the account is signed out", async () => {
    const { adapter } = server(new TypeError("Failed to fetch"));
    await expect(adapter.run(input([]))).rejects.toMatchObject({ status: "offline" });
    await expect(adapter.run({ ...input([]), secret: undefined })).rejects.toMatchObject({
      status: "signedOut",
    });
  });

  test("an unexpected answer is an error", async () => {
    const { adapter } = server(json({ cursor: "x" }));
    await expect(adapter.run(input([]))).rejects.toMatchObject({ status: "error" });
  });

  test("compares JSON regardless of key order", () => {
    expect(same({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(same({ a: 1 }, { a: 2 })).toBe(false);
    expect(same([1], { 0: 1 })).toBe(false);
  });
});

describe("Taskies adapter with end-to-end encryption", () => {
  const key = () => ({ kid: ring.keyring.kid, key: ring.key });
  const on = (extra: object = {}): Account => ({
    ...ACCOUNT,
    state: { cursor: 40, keyring: ring.keyring, keyringSeq: 30, ...extra },
  });
  const sealed = (kind: string, id: string, data: object): Envelope =>
    sealRecord(ring.key, ring.keyring.kid, kind, id, { id, ...data });

  test("a device without the key is locked: it only looks for a newer keyring", async () => {
    const { calls, adapter } = server(sync({ cursor: 44 }));
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: on(),
    });
    expect(calls.map((call) => call.body)).toEqual([{ cursor: 40 }]);
    expect(output.locked).toBe(true);
    expect(output.done).toEqual([]);
    expect(output.remote).toEqual({});
    expect(output.state).toMatchObject({ cursor: 40 });
  });

  test("pushes the pending keyring first and encrypts records bound to their id", async () => {
    const { calls, adapter } = server(
      sync({
        cursor: 42,
        accepted: [
          { kind: "keyring", id: "keyring", seq: 41 },
          { kind: "tasks", id: "t1", seq: 42 },
        ],
      })
    );
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret", updatedAt: 9 })]),
      account: on({ pending: true }),
      key: key(),
    });
    const push = calls[0]?.body.push as { kind: string; data: unknown }[];
    expect(push.map((change) => change.kind)).toEqual(["keyring", "tasks"]);
    expect(JSON.stringify(push)).not.toContain("Secret");
    const envelope = push[1]?.data as Envelope;
    expect(isEnvelope(envelope)).toBe(true);
    expect(openRecord(ring.key, ring.keyring.kid, "tasks", "t1", envelope)).toEqual({
      id: "t1",
      title: "Secret",
      updatedAt: 9,
    });
    expect(output.state).toMatchObject({ cursor: 42, keyringSeq: 41 });
    expect((output.state as { pending?: boolean }).pending).toBeUndefined();
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
  });

  test("decrypts pulled records and ignores plaintext newer than the keyring", async () => {
    const { adapter } = server(
      sync({
        cursor: 45,
        pull: [
          {
            kind: "tasks",
            id: "t1",
            data: sealed("tasks", "t1", { title: "Mine" }),
            seq: 43,
            updatedAt: 1,
          },
          { kind: "tasks", id: "t2", data: { id: "t2", title: "Injected" }, seq: 44, updatedAt: 1 },
          // A ciphertext moved to another record fails to open.
          {
            kind: "tasks",
            id: "t3",
            data: sealed("tasks", "t1", { title: "Moved" }),
            seq: 45,
            updatedAt: 1,
          },
        ],
      })
    );
    const output = await adapter.run({ ...input([]), account: on(), key: key() });
    expect(output.remote.tasks?.put).toEqual([{ id: "t1", title: "Mine" }]);
    expect(output.warnings.join(" ")).toContain("unencrypted tasks record was ignored");
    expect(output.warnings.join(" ")).toContain("could not be decrypted");
    expect(output.state).toMatchObject({ cursor: 45 });
  });

  test("pulls before a plaintext push and encrypts when encryption was turned on", async () => {
    const { calls, adapter } = server(
      sync({
        cursor: 41,
        pull: [{ kind: "keyring", id: "keyring", data: ring.keyring, seq: 41, updatedAt: 1 }],
      }),
      sync({ cursor: 42, accepted: [{ kind: "tasks", id: "t1", seq: 42 }] })
    );
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      key: key(),
    });
    expect(calls[0]?.body).toEqual({ cursor: 40 });
    expect(JSON.stringify(calls[1]?.body)).not.toContain("Secret");
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
  });

  test("without the key a device that learns of encryption sends nothing", async () => {
    const { calls, adapter } = server(
      sync({
        cursor: 41,
        pull: [{ kind: "keyring", id: "keyring", data: ring.keyring, seq: 41, updatedAt: 1 }],
      })
    );
    const output = await adapter.run(input([change("tasks", "t1", { title: "Secret" })]));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.push).toBeUndefined();
    expect(output.locked).toBe(true);
    expect(output.done).toEqual([]);
  });

  test("a keyring that turns up after its records: finds it, then stops before the first", async () => {
    const { calls, adapter } = server(
      sync({
        cursor: 2,
        more: true,
        pull: [
          { kind: "labels", id: "l1", data: { id: "l1", name: "Old" }, seq: 1, updatedAt: 1 },
          {
            kind: "tasks",
            id: "t1",
            data: sealed("tasks", "t1", { title: "A" }),
            seq: 2,
            updatedAt: 1,
          },
        ],
      }),
      sync({
        cursor: 3,
        pull: [{ kind: "keyring", id: "keyring", data: ring.keyring, seq: 3, updatedAt: 1 }],
      }),
      sync({
        cursor: 3,
        pull: [
          {
            kind: "tasks",
            id: "t1",
            data: sealed("tasks", "t1", { title: "A" }),
            seq: 2,
            updatedAt: 1,
          },
          { kind: "keyring", id: "keyring", data: ring.keyring, seq: 3, updatedAt: 1 },
        ],
      })
    );
    const output = await adapter.run({
      ...input([]),
      account: { ...ACCOUNT, state: { cursor: 0 } },
    });
    expect(calls.map((call) => call.body.cursor)).toEqual([0, 1, 1]);
    expect(output.locked).toBe(true);
    expect(output.remote.labels?.put).toEqual([{ id: "l1", name: "Old" }]);
    expect(output.remote.tasks).toBeUndefined();
    expect(output.state).toMatchObject({ cursor: 1, keyringSeq: 3 });
  });

  test("changes refused in the old form go out again once the keyring changed", async () => {
    const { adapter } = server(
      sync(),
      sync({
        cursor: 50,
        rejected: [{ kind: "labels", id: "l1", reason: "invalid", message: "encryption is on" }],
        pull: [{ kind: "keyring", id: "keyring", data: ring.keyring, seq: 50, updatedAt: 1 }],
      })
    );
    const output = await adapter.run({
      ...input([change("labels", "l1", { name: "Plain" })]),
      key: key(),
    });
    expect(output.done).toEqual([]);
    expect(output.warnings).toEqual([]);
    expect(output.state).toMatchObject({ keyring: ring.keyring, keyringSeq: 50 });
  });
});

describe("Taskies adapter with a key vault", () => {
  const key = () => ({ kid: ring.keyring.kid, key: ring.key });
  const plain = (extra: object = {}): Account => ({
    ...ACCOUNT,
    state: { cursor: 40, ...extra },
  });

  test("the vault decides: records go out with its key id, whatever the keyring says", async () => {
    const off = disableKeyring(ring.keyring, ring.key, 200);
    const { calls, adapter } = withVault(
      { header: vault.header },
      sync({
        cursor: 42,
        accepted: [{ kind: "tasks", id: "t1", seq: 42 }],
        // An old device's keyring, stale by design: kept, never checked against the key.
        pull: [{ kind: "keyring", id: "keyring", data: off, seq: 41, updatedAt: 1 }],
      })
    );
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret", updatedAt: 9 })]),
      account: plain(),
      key: vault.keys,
    });
    const push = calls[0]?.body.push as { kind: string; data: Envelope }[];
    expect(JSON.stringify(push)).not.toContain("Secret");
    expect(push[0]?.data.kid).toBe(vault.keys.kid);
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
    expect(output.state).toMatchObject({
      vault: vault.keys.kid,
      vaultEpoch: 1,
      keyring: off,
      // Under a vault a pulled keyring only moves the push base, never the plaintext window.
      keyringBase: 41,
    });
    expect(output.state).not.toHaveProperty("keyringSeq");
    expect(output.vault).toEqual(vault.header);
  });

  test("without the key a vault locks the device, and nothing is read or sent", async () => {
    const { calls, adapter } = withVault({ header: vault.header });
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: plain(),
    });
    expect(calls).toHaveLength(0);
    expect(output.locked).toBe(true);
    expect(output.state).toMatchObject({ vault: vault.keys.kid, vaultEpoch: 1 });
  });

  test("a vault older than the epoch seen stops sync", async () => {
    const { calls, adapter } = withVault({ header: vault.header });
    const error = await adapter
      .run({
        ...input([change("tasks", "t1", { title: "Secret" })]),
        account: plain({ vault: vault.keys.kid, vaultEpoch: 2 }),
        key: vault.keys,
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: "error" });
    expect(String(error)).toContain("does not match this device's key");
    expect(calls).toHaveLength(0);
  });

  test("a vault whose seal does not verify stops sync", async () => {
    const slots = vault.header.slots.map((slot) => ({ ...slot, label: "Changed" }));
    const { calls, adapter } = withVault({ header: { ...vault.header, slots } });
    await expect(
      adapter.run({ ...input([]), account: plain(), key: vault.keys })
    ).rejects.toMatchObject({ status: "error" });
    expect(calls).toHaveLength(0);
  });

  test("a hidden vault stops sync unless the keyring says off with the key's seal", async () => {
    const seen = { vault: ring.keyring.kid, vaultEpoch: 1, keyring: ring.keyring, keyringSeq: 30 };
    const hidden = server(sync({ cursor: 40 }));
    await expect(
      hidden.adapter.run({
        ...input([change("tasks", "t1", { title: "Secret" })]),
        account: plain(seen),
        key: key(),
      })
    ).rejects.toMatchObject({ status: "error" });
    expect(hidden.calls.map((call) => call.body.push)).toEqual([undefined]);

    const off = disableKeyring(ring.keyring, ring.key, 200);
    const turned = server(
      sync({
        cursor: 41,
        pull: [{ kind: "keyring", id: "keyring", data: off, seq: 41, updatedAt: 1 }],
      }),
      sync({ cursor: 41 }),
      sync({ cursor: 42, accepted: [{ kind: "tasks", id: "t1", seq: 42 }] })
    );
    const output = await turned.adapter.run({
      ...input([change("tasks", "t1", { title: "Plain now" })]),
      account: plain(seen),
      key: key(),
    });
    const state = readState(output.state);
    expect(state.vault).toBeUndefined();
    expect(state.keyring).toEqual(off);
    expect(output.vault).toBeNull();
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
  });

  test("a vault of another key stops a device that holds a key, unless that key was turned off", async () => {
    // The device holds the keyring's key; the server serves a vault of a key of its own.
    const swapped = withVault({ header: vault.header }, sync({ cursor: 40 }));
    await expect(
      swapped.adapter.run({
        ...input([change("tasks", "t1", { title: "Secret" })]),
        account: plain({ keyring: ring.keyring, keyringSeq: 30 }),
        key: key(),
      })
    ).rejects.toMatchObject({ status: "error" });
    // Only reads: nothing pushed.
    expect(swapped.calls.map((call) => call.body.push)).toEqual([undefined]);

    // With a keyring that says off for the held key, sealed with it, the device follows (and
    // locks, since it lacks the new key).
    const off = disableKeyring(ring.keyring, ring.key, 200);
    const followed = withVault(
      { header: vault.header },
      sync({
        cursor: 41,
        pull: [{ kind: "keyring", id: "keyring", data: off, seq: 41, updatedAt: 1 }],
      })
    );
    const output = await followed.adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: plain({ keyring: ring.keyring, keyringSeq: 30 }),
      key: key(),
    });
    expect(output.locked).toBe(true);
    expect(output.state).toMatchObject({ vault: vault.keys.kid, released: ring.keyring.kid });
  });

  test("a removal whose answer was lost finishes turning off from the kept keyring", async () => {
    const off = keyringOff(vault.keys, 300);
    const { calls, adapter } = server(
      sync({ cursor: 41, accepted: [{ kind: "keyring", id: "keyring", seq: 41 }] }),
      sync({ cursor: 41 }),
      sync({ cursor: 41 }),
      sync({ cursor: 41 })
    );
    const output = await adapter.run({
      ...input([]),
      account: plain({ vault: vault.keys.kid, vaultEpoch: 1, off }),
      key: vault.keys,
    });
    // The rewrite reads the account first; the push then carries the keyring.
    const pushes = calls.flatMap((call) => (call.body.push ?? []) as { kind: string }[]);
    expect(pushes.find((change) => change.kind === "keyring")).toMatchObject({
      data: { enabled: false, kid: vault.keys.kid },
    });
    const state = readState(output.state);
    expect(state.vault).toBeUndefined();
    expect(state.off).toBeUndefined();
    expect(state.keyring).toEqual(off);
  });

  test("moves an enabled keyring into a vault with the same key after the run", async () => {
    const fake: FakeVault = {
      requests: [],
      create: (body) => json({ data: { ...body, epoch: 1 } }, 201),
    };
    const { adapter } = withVault(fake, sync({ cursor: 41 }));
    const output = await adapter.run({
      ...input([]),
      account: { ...ACCOUNT, state: { cursor: 40, keyring: ring.keyring, keyringSeq: 30 } },
      key: key(),
    });
    const posted = fake.requests?.find((request) => request.method === "POST")?.body as NewVault;
    expect(posted.kid).toBe(ring.keyring.kid);
    expect(posted.slots.map((slot) => slot.scheme)).toEqual([
      "taskies/keyring/v1",
      "taskies/keyring/v1",
    ]);
    expect(output.state).toMatchObject({ vault: ring.keyring.kid, vaultEpoch: 1 });
  });

  test("a move that needs a fresh sign-in keeps the account on its keyring", async () => {
    const fake: FakeVault = {
      create: () => json({ error: "Sign in again", code: "REAUTH_REQUIRED" }, 401),
    };
    const { adapter } = withVault(
      fake,
      sync({ cursor: 41, accepted: [{ kind: "tasks", id: "t1", seq: 41 }] })
    );
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: { ...ACCOUNT, state: { cursor: 40, keyring: ring.keyring, keyringSeq: 30 } },
      key: key(),
    });
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
    expect(readState(output.state).vault).toBeUndefined();
    expect(output.locked).toBeUndefined();
  });
});
