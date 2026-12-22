import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Account } from "@taskies/wasm";
import {
  createVault,
  type Envelope,
  keyringOff,
  type NewVault,
  openRecord,
  sealRecord,
  type VaultHeader,
  type VaultKeys,
} from "@taskies/wasm/crypto";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { emptySnapshot, syncKey } from "@web/store/types";
import { readState, same, TaskiesAdapter } from "@web/sync/taskies";
import { type Outgoing, type RunInput, SyncError } from "@web/sync/types";

let vault: { header: VaultHeader; keys: VaultKeys };
/** The key of an earlier vault of the account, turned off since. */
let old: { header: VaultHeader; keys: VaultKeys };

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
  const created = createVault("correct horse battery", 1);
  vault = { header: { ...created.vault, epoch: 1 }, keys: created.keys };
  const earlier = createVault("correct horse battery", 1);
  old = { header: { ...earlier.vault, epoch: 1 }, keys: earlier.keys };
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
    entry: { id: syncKey("a1", kind, id), account: "a1", kind, record: id, version: 1, at: 4_000 },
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
    expect(calls[0]?.body).toEqual({
      cursor: 40,
      push: [
        {
          kind: "tasks",
          id: "t1",
          data: { id: "t1", title: "A", updatedAt: 9 },
          updatedAt: 9,
          base: 12,
        },
        { kind: "labels", id: "l1", data: null, updatedAt: 4_000, base: null },
      ],
    });
    expect(output.state).toEqual({ cursor: 41 });
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
    expect(output.meta).toEqual([{ id: syncKey("a1", "tasks", "t1"), seq: 41 }]);
  });

  test("a conflict stores the server's copy; an invalid change is dropped with a warning", async () => {
    const current = { id: "t1", title: "Theirs", updatedAt: 20 };
    const { adapter } = server(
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
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual({ cursor: 45 });
    expect(output.state).toEqual({ cursor: 50 });
    expect(output.remote.projects?.put?.map((row) => row.id)).toEqual(["p1"]);
    expect(output.remote.tasks).toEqual({ delete: ["t2"] });
    expect(output.meta).toContainEqual({ id: syncKey("a1", "tasks", "t1"), seq: 50 });
  });

  test("batches pushes at 500", async () => {
    const changes = Array.from({ length: 501 }, (_, index) =>
      change("tasks", `t${index}`, { title: "x" })
    );
    const { calls, adapter } = server(sync(), sync());
    await adapter.run(input(changes));
    expect(calls.map((call) => call.body.push?.length)).toEqual([500, 1]);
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

describe("Taskies adapter with a key vault", () => {
  const plain = (extra: object = {}): Account => ({
    ...ACCOUNT,
    state: { cursor: 40, ...extra },
  });
  const on = (extra: object = {}): Account =>
    plain({ vault: vault.keys.kid, vaultEpoch: 1, ...extra });
  const sealed = (kind: string, id: string, data: object): Envelope =>
    sealRecord(vault.keys.key, vault.keys.kid, kind, id, { id, ...data });

  test("the vault decides: records go out sealed with its key id", async () => {
    const off = keyringOff(old.keys, 200);
    const { calls, adapter } = withVault(
      { header: vault.header },
      sync({
        cursor: 42,
        accepted: [{ kind: "tasks", id: "t1", seq: 42 }],
        // The "off" of an earlier key: kept as the next push's base, deciding nothing.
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
    expect(openRecord(vault.keys.key, vault.keys.kid, "tasks", "t1", push[0]?.data)).toEqual({
      id: "t1",
      title: "Secret",
      updatedAt: 9,
    });
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
    expect(output.state).toMatchObject({
      vault: vault.keys.kid,
      vaultEpoch: 1,
      keyring: off,
      keyringSeq: 41,
    });
    expect(output.vault).toEqual(vault.header);
  });

  test("decrypts pulled records and ignores plaintext while encryption is on", async () => {
    const { adapter } = withVault(
      { header: vault.header },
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
    const output = await adapter.run({ ...input([]), account: on(), key: vault.keys });
    expect(output.remote.tasks?.put).toEqual([{ id: "t1", title: "Mine" }]);
    expect(output.warnings.join(" ")).toContain("unencrypted tasks record was ignored");
    expect(output.warnings.join(" ")).toContain("could not be decrypted");
    expect(output.state).toMatchObject({ cursor: 45 });
  });

  test("without the key a vault locks the device, and nothing is read or sent", async () => {
    const { calls, adapter } = withVault({ header: vault.header });
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: plain(),
    });
    expect(calls).toHaveLength(0);
    expect(output.locked).toBe(true);
    expect(output.done).toEqual([]);
    expect(output.state).toMatchObject({ vault: vault.keys.kid, vaultEpoch: 1 });
  });

  test("a vault older than the epoch seen stops sync, whatever its key", async () => {
    const { calls, adapter } = withVault({ header: vault.header });
    const error = await adapter
      .run({
        ...input([change("tasks", "t1", { title: "Secret" })]),
        account: on({ vaultEpoch: 2 }),
        key: vault.keys,
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: "error" });
    expect(String(error)).toContain("do not match this device's key");
    // A device without any key, after encryption was off: epochs do not start over.
    await expect(
      adapter.run({ ...input([]), account: plain({ vaultEpoch: 2 }) })
    ).rejects.toMatchObject({ status: "error" });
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

  test("an envelope while there was no vault: reads the vault again, and waits without the key", async () => {
    let reads = 0;
    const fake: FakeVault = {
      get header() {
        return reads++ > 0 ? vault.header : undefined;
      },
    };
    const { calls, adapter } = withVault(
      fake,
      sync({
        cursor: 42,
        pull: [
          { kind: "labels", id: "l1", data: { id: "l1", name: "Old" }, seq: 41, updatedAt: 1 },
          {
            kind: "tasks",
            id: "t1",
            data: sealed("tasks", "t1", { title: "A" }),
            seq: 42,
            updatedAt: 1,
          },
        ],
      })
    );
    const output = await adapter.run({ ...input([]), account: plain() });
    expect(calls).toHaveLength(1);
    expect(output.locked).toBe(true);
    expect(output.remote.labels?.put).toEqual([{ id: "l1", name: "Old" }]);
    expect(output.remote.tasks).toBeUndefined();
    // Stopped right before the record it cannot read.
    expect(output.state).toMatchObject({ cursor: 41, vault: vault.keys.kid });
  });

  test("an envelope with still no vault is a leftover: skipped with a warning", async () => {
    const page = () =>
      sync({
        cursor: 42,
        pull: [
          {
            kind: "tasks",
            id: "t1",
            data: sealed("tasks", "t1", { title: "A" }),
            seq: 41,
            updatedAt: 1,
          },
          { kind: "labels", id: "l1", data: { id: "l1", name: "New" }, seq: 42, updatedAt: 1 },
        ],
      });
    const { calls, adapter } = server(page(), page());
    const output = await adapter.run({ ...input([]), account: plain() });
    expect(calls.map((call) => call.body.cursor)).toEqual([40, 40]);
    expect(output.locked).toBeUndefined();
    expect(output.remote.labels?.put).toEqual([{ id: "l1", name: "New" }]);
    expect(output.warnings.join(" ")).toContain("no key for it");
    expect(output.state).toMatchObject({ cursor: 42 });
  });

  test("changes refused in the old form go out again next time", async () => {
    const { adapter } = server(
      sync({
        cursor: 50,
        rejected: [
          {
            kind: "labels",
            id: "l1",
            reason: "invalid",
            message:
              "End-to-end encryption is on for this account: unlock encryption to sync this change.",
          },
        ],
      })
    );
    const output = await adapter.run(input([change("labels", "l1", { name: "Plain" })]));
    expect(output.done).toEqual([]);
    expect(output.warnings).toEqual([]);
  });

  test("a hidden vault stops sync unless the keyring says off with the key's seal", async () => {
    const seen = { vault: old.keys.kid, vaultEpoch: 1 };
    const hidden = server(sync({ cursor: 40 }));
    await expect(
      hidden.adapter.run({
        ...input([change("tasks", "t1", { title: "Secret" })]),
        account: plain(seen),
        key: old.keys,
      })
    ).rejects.toMatchObject({ status: "error" });
    expect(hidden.calls.map((call) => call.body.push)).toEqual([undefined]);

    // A keyring of another key, or with a seal that does not verify, proves nothing.
    const forged = { ...keyringOff(old.keys, 200), updatedAt: 201 };
    const fake = server(
      sync({
        cursor: 41,
        pull: [{ kind: "keyring", id: "keyring", data: forged, seq: 41, updatedAt: 1 }],
      })
    );
    await expect(
      fake.adapter.run({ ...input([]), account: plain(seen), key: old.keys })
    ).rejects.toMatchObject({ status: "error" });

    const off = keyringOff(old.keys, 200);
    const turned = server(
      sync({
        cursor: 41,
        pull: [{ kind: "keyring", id: "keyring", data: off, seq: 41, updatedAt: 1 }],
      }),
      sync({ cursor: 42, accepted: [{ kind: "tasks", id: "t1", seq: 42 }] })
    );
    const output = await turned.adapter.run({
      ...input([change("tasks", "t1", { title: "Plain now" })]),
      account: plain(seen),
      key: old.keys,
    });
    const state = readState(output.state);
    expect(state.vault).toBeUndefined();
    // The epoch stays: the next vault starts above it.
    expect(state.vaultEpoch).toBe(1);
    expect(state.keyring).toEqual(off);
    expect(output.vault).toBeNull();
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
  });

  test("a vault of another key stops a device that holds a key, unless that key was turned off", async () => {
    // The device holds an earlier key; the server serves a vault of a key of its own.
    const swapped = withVault({ header: vault.header }, sync({ cursor: 40 }));
    await expect(
      swapped.adapter.run({
        ...input([change("tasks", "t1", { title: "Secret" })]),
        account: plain(),
        key: old.keys,
      })
    ).rejects.toMatchObject({ status: "error" });
    // Only reads: nothing pushed.
    expect(swapped.calls.map((call) => call.body.push)).toEqual([undefined]);

    // With a keyring that says off for the held key, sealed with it, the device follows (and
    // locks, since it lacks the new key).
    const off = keyringOff(old.keys, 200);
    const followed = withVault(
      { header: vault.header },
      sync({
        cursor: 41,
        pull: [{ kind: "keyring", id: "keyring", data: off, seq: 41, updatedAt: 1 }],
      })
    );
    const output = await followed.adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: plain(),
      key: old.keys,
    });
    expect(output.locked).toBe(true);
    expect(output.state).toMatchObject({ vault: vault.keys.kid, released: old.keys.kid });
  });

  test("a removal whose answer was lost finishes turning off from the kept keyring", async () => {
    const off = keyringOff(vault.keys, 300);
    const { calls, adapter } = server(
      sync({ cursor: 41 }),
      sync({ cursor: 41, accepted: [{ kind: "keyring", id: "keyring", seq: 41 }] })
    );
    const output = await adapter.run({
      ...input([]),
      account: on({ off }),
      key: vault.keys,
    });
    // The rewrite reads the account first; the push then carries the keyring.
    const pushes = calls.flatMap((call) => (call.body.push ?? []) as { kind: string }[]);
    expect(pushes.find((change) => change.kind === "keyring")).toMatchObject({
      data: { kid: vault.keys.kid, updatedAt: 300 },
      base: null,
    });
    const state = readState(output.state);
    expect(state.vault).toBeUndefined();
    expect(state.off).toBeUndefined();
    expect(state.pending).toBeUndefined();
    expect(state.keyring).toEqual(off);
    expect(state.keyringSeq).toBe(41);
  });

  test("a keyring push that lost to a newer one is dropped; one that lost to an older one goes out again", async () => {
    const mine = keyringOff(old.keys, 200);
    const conflict = (theirs: unknown) =>
      sync({
        cursor: 41,
        rejected: [
          {
            kind: "keyring",
            id: "keyring",
            reason: "conflict",
            current: { data: theirs, seq: 41, updatedAt: 1 },
          },
        ],
      });
    const newer = keyringOff(vault.keys, 300);
    const lost = server(conflict(newer));
    const dropped = readState(
      (
        await lost.adapter.run({
          ...input([]),
          account: plain({ keyring: mine, pending: true }),
          key: old.keys,
        })
      ).state
    );
    expect(dropped).toMatchObject({ keyring: newer, keyringSeq: 41 });
    expect(dropped.pending).toBeUndefined();

    const older = keyringOff(vault.keys, 100);
    const won = server(conflict(older));
    const kept = readState(
      (
        await won.adapter.run({
          ...input([]),
          account: plain({ keyring: mine, pending: true }),
          key: old.keys,
        })
      ).state
    );
    expect(kept).toMatchObject({ keyring: mine, keyringSeq: 41, pending: true });
  });
});
