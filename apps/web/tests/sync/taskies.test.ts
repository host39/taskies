import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Account } from "@taskies/wasm";
import {
  createVault,
  disableVault,
  type Envelope,
  type NewVault,
  openRecord,
  type RetiredKey,
  sealPart,
  sealRecord,
  type VaultHeader,
  type VaultKeys,
} from "@taskies/wasm/crypto";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { emptySnapshot, syncKey } from "@web/store/types";
import { same, TaskiesAdapter } from "@web/sync/taskies";
import { type Outgoing, type RunInput, SyncError, UnprovenError } from "@web/sync/types";

let vault: { header: VaultHeader; keys: VaultKeys };
/** The key of an earlier vault of the account, turned off since. */
let old: { header: VaultHeader; keys: VaultKeys; end: RetiredKey };

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
  const created = createVault("correct horse battery", 1);
  vault = { header: { ...created.vault, epoch: 1 }, keys: created.keys };
  const earlier = createVault("correct horse battery", 1);
  const header = { ...earlier.vault, epoch: 1 };
  const { retiredSeal } = disableVault(header, earlier.keys, 1);
  old = {
    header,
    keys: earlier.keys,
    end: { kid: header.kid, epoch: 1, seal: retiredSeal },
  };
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
  retired?: RetiredKey[];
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
      if (url.endsWith("/retired")) return json({ items: vault.retired ?? [] });
      if (method === "GET") {
        return vault.header
          ? json({ data: vault.header })
          : json({ error: "No vault", code: "VAULT_MISSING" }, 404);
      }
      if (method === "POST" && vault.create) return vault.create(body as NewVault);
      return json({ error: "Not found", code: "ENTITY_NOT_FOUND" }, 404);
    }
    if (new URL(url).pathname.startsWith("/api/auth/")) {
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

function change(kind: "tasks" | "labels" | "projects", id: string, data: object | null): Outgoing {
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
  test("sends a shared move and deletion with their original list", async () => {
    const { calls, adapter } = server(sync());
    const changes = [change("tasks", "t1", { projectId: "other" }), change("tasks", "t2", null)];
    for (const { entry } of changes) entry.sourceList = "team";
    await adapter.run(input(changes));
    expect(calls[0]?.body.push).toMatchObject([
      { id: "t1", sourceList: "team", data: { projectId: "other" } },
      { id: "t2", sourceList: "team", data: null },
    ]);
  });

  test("retires the whole project with exact bases and never falls back to a normal sync", async () => {
    const { calls, adapter } = server(
      json({}, 404),
      sync({
        accepted: [
          { kind: "projects", id: "p", seq: 41 },
          { kind: "tasks", id: "t", seq: 42 },
        ],
      })
    );
    const batch = input(
      [change("projects", "p", null), change("tasks", "t", null)],
      [
        [syncKey("a1", "projects", "p"), 20],
        [syncKey("a1", "tasks", "t"), 29],
      ]
    );
    expect(await adapter.retire(batch)).toBe(false);
    expect(await adapter.retire(batch)).toBe(true);
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
      "/api/v1/sync/retire",
      "/api/v1/sync/retire",
    ]);
    expect(calls[0]?.body).toMatchObject({
      cursor: 40,
      push: [
        { kind: "projects", data: null, base: 20 },
        { kind: "tasks", data: null, base: 29 },
      ],
    });
  });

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

  test("records acknowledgements only for changes in the current request", async () => {
    const { adapter } = server(
      sync({
        accepted: [{ kind: "attachments", id: "unused", seq: 41 }],
        rejected: [{ kind: "tasks", id: "unsent", reason: "invalid" }],
      })
    );
    const output = await adapter.run(input([]));
    expect(output.done).toEqual([]);
    expect(output.meta).toEqual([]);
    expect(output.warnings).toEqual([]);
  });

  test("a conflict stores the server's copy; an invalid change is dropped with a warning", async () => {
    const current = { id: "t1", projectId: "p1", title: "Theirs", createdAt: 1, updatedAt: 20 };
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

  test("invalid records are skipped while other records on the page are stored", async () => {
    const good = { id: "l1", name: "Home", createdAt: 1, updatedAt: 1 };
    const { adapter } = server(
      sync({
        cursor: 43,
        pull: [
          { kind: "labels", id: "l2", data: { id: "l2", name: "" }, seq: 42, updatedAt: 1 },
          { kind: "labels", id: good.id, data: good, seq: 43, updatedAt: 1 },
        ],
      })
    );
    const output = await adapter.run(input([]));
    expect(output.remote.labels?.put).toEqual([good]);
    expect(output.state).toMatchObject({ cursor: 43 });
    expect(output.warnings.join(" ")).toContain("data is invalid");
  });

  test("a rejected edit stays pending when the replacement fails validation", async () => {
    const { adapter } = server(
      sync({
        cursor: 42,
        rejected: [
          {
            kind: "tasks",
            id: "t1",
            reason: "conflict",
            current: {
              kind: "tasks",
              id: "t1",
              seq: 41,
              updatedAt: 2,
              data: { id: "t1", projectId: "home", title: "", createdAt: 1, updatedAt: 2 },
            },
          },
        ],
      })
    );
    const run = input([change("tasks", "t1", { title: "Pending" })]);
    run.snapshot.projects.push({
      id: "home",
      account: ACCOUNT.id,
      name: "Home",
      color: "",
      order: 0,
      parentId: null,
      inbox: false,
      createdAt: 1,
      updatedAt: 2,
    });
    const output = await adapter.run(run);
    expect(output.done).toEqual([]);
    expect(output.remote.tasks).toBeUndefined();
    expect(output.warnings.join(" ")).toContain("Home");
  });

  for (const encrypted of [false, true]) {
    test(`${encrypted ? "encrypted" : "plain"} list members see valid shared rows and a named warning`, async () => {
      const project = { id: "home", name: "Groceries", createdAt: 1, updatedAt: 1 };
      const task = {
        id: "milk",
        projectId: "home",
        title: "Milk",
        labels: ["own"],
        reminders: [{ kind: "beforeDue", minutes: 5 }],
        links: [{ app: "habits", server: "https://habits.example", id: "one" }],
        createdAt: 1,
        updatedAt: 2,
      };
      const { title: _, ...incomplete } = task;
      const rows = [
        task,
        incomplete,
        { ...task, labels: false },
        { ...task, links: [{ ...task.links[0], app: "unknown" }] },
        {
          ...task,
          due: { date: "2026-10-01", time: null },
          recurrence: { rule: "FREQ=NOT_A_FREQUENCY", fromCompletion: false },
        },
        { ...task, id: "other" },
        { ...task, id: "last", title: "Bread" },
      ];
      const group = encrypted ? "groceries-group" : undefined;
      const record = (kind: string, id: string, body: object, seq: number) => ({
        kind,
        id,
        seq,
        updatedAt: seq,
        data: group
          ? { list: project.id, group, shared: sealPart(old.keys, "shared", kind, id, body) }
          : body,
      });
      const { adapter } = withVault(
        encrypted ? { header: vault.header } : {},
        sync({
          cursor: 48,
          shares: [{ id: project.id, role: "editor", owner: "other", group }],
          pull: [
            record("projects", project.id, project, 41),
            ...rows.map((body, index) =>
              record("tasks", body.id === "last" ? "last" : "milk", body, 42 + index)
            ),
          ],
        })
      );
      const run = input([]);
      if (encrypted) {
        run.account = {
          ...ACCOUNT,
          state: { cursor: 40, vault: vault.keys.kid, vaultEpoch: 1, form: vault.keys.kid },
        };
        run.key = vault.keys;
        // Only key lookup is stubbed. The adapter opens real shared envelopes.
        adapter.groups = async () =>
          ({ keys: async () => old.keys }) as unknown as Awaited<ReturnType<typeof adapter.groups>>;
      }
      const output = await adapter.run(run);
      const tasks = output.remote.tasks?.put ?? [];
      expect(tasks.map(({ title }) => title)).toEqual(["Milk", "Bread"]);
      expect(tasks[0].labels).toEqual([]);
      expect(tasks[0].reminders).toBeUndefined();
      expect(tasks[0].links).toBeUndefined();
      expect(output.warnings.join(" ")).toContain("Groceries");
    });
  }

  test("pages while more is true; its own accepted records come back as no-ops", async () => {
    const mine = { id: "t1", projectId: "p1", title: "Mine", createdAt: 1, updatedAt: 9 };
    const { calls, adapter } = server(
      sync({
        cursor: 45,
        accepted: [{ kind: "tasks", id: "t1", seq: 50 }],
        pull: [
          {
            kind: "projects",
            id: "p1",
            data: { id: "p1", name: "P", createdAt: 1, updatedAt: 1 },
            seq: 45,
            updatedAt: 1,
          },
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
            data: { updatedAt: 9, title: "Mine", id: "t1", projectId: "p1", createdAt: 1 },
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
    plain({ vault: vault.keys.kid, vaultEpoch: 1, form: vault.keys.kid, ...extra });
  const sealed = (kind: string, id: string, data: object): Envelope =>
    sealRecord(vault.keys, kind, id, { id, ...data });

  test("the vault decides: records go out sealed with its key id", async () => {
    const { calls, adapter } = withVault(
      { header: vault.header },
      sync({ cursor: 42, accepted: [{ kind: "tasks", id: "t1", seq: 42 }] })
    );
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret", updatedAt: 9 })]),
      account: plain(),
      key: vault.keys,
    });
    const push = calls[0]?.body.push as { kind: string; data: Envelope }[];
    expect(JSON.stringify(push)).not.toContain("Secret");
    expect(push[0]?.data.kid).toBe(vault.keys.kid);
    expect(openRecord(vault.keys, "tasks", "t1", push[0]?.data)).toEqual({
      id: "t1",
      title: "Secret",
      updatedAt: 9,
    });
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
    expect(output.state).toMatchObject({
      vault: vault.keys.kid,
      vaultEpoch: 1,
      form: vault.keys.kid,
    });
    expect(output.vault).toEqual(vault.header);
  });

  test("decrypts pulled records and encrypts plaintext until everything is encrypted", async () => {
    const fields = { projectId: "p1", createdAt: 1, updatedAt: 1 };
    const { calls, adapter } = withVault(
      { header: vault.header },
      sync({
        cursor: 45,
        pull: [
          {
            kind: "tasks",
            id: "t1",
            data: sealed("tasks", "t1", { title: "Mine", ...fields }),
            seq: 43,
            updatedAt: 1,
          },
          {
            kind: "tasks",
            id: "t2",
            data: { id: "t2", title: "Straggler", ...fields },
            seq: 44,
            updatedAt: 1,
          },
          // A ciphertext moved to another record fails to open.
          {
            kind: "tasks",
            id: "t3",
            data: sealed("tasks", "t1", { title: "Moved" }),
            seq: 45,
            updatedAt: 1,
          },
        ],
      }),
      sync({ cursor: 46, accepted: [{ kind: "tasks", id: "t2", seq: 46 }] })
    );
    const account = on({ form: undefined });
    const output = await adapter.run({ ...input([]), account, key: vault.keys });
    expect(output.remote.tasks?.put).toEqual([
      { id: "t1", title: "Mine", ...fields },
      { id: "t2", title: "Straggler", ...fields },
    ]);
    expect(calls[1]?.body.push).toMatchObject([
      { id: "t2", data: { kid: vault.keys.kid }, updatedAt: 1, base: 44 },
    ]);
    expect(output.warnings.join(" ")).toContain("could not be decrypted");
    expect(output.state).toMatchObject({ cursor: 46 });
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
    // No key checked the epoch yet.
    expect(output.state).toEqual({ cursor: 40, vault: vault.keys.kid });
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
    expect(String(error)).toContain("do not match, this device's key");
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
          {
            kind: "labels",
            id: "l1",
            data: { id: "l1", name: "Old", createdAt: 1, updatedAt: 1 },
            seq: 41,
            updatedAt: 1,
          },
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
    expect(output.remote.labels?.put).toEqual([
      { id: "l1", name: "Old", createdAt: 1, updatedAt: 1 },
    ]);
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
          {
            kind: "labels",
            id: "l1",
            data: { id: "l1", name: "New", createdAt: 1, updatedAt: 1 },
            seq: 42,
            updatedAt: 1,
          },
        ],
      });
    const { calls, adapter } = server(page(), page());
    const output = await adapter.run({ ...input([]), account: plain() });
    expect(calls.map((call) => call.body.cursor)).toEqual([40, 40]);
    expect(output.locked).toBeUndefined();
    expect(output.remote.labels?.put).toEqual([
      { id: "l1", name: "New", createdAt: 1, updatedAt: 1 },
    ]);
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
            code: "ENCRYPTION_REQUIRED",
          },
        ],
      })
    );
    const output = await adapter.run(input([change("labels", "l1", { name: "Plain" })]));
    expect(output.done).toEqual([]);
    expect(output.warnings).toEqual([]);
  });

  test("a hidden vault stops sync, unless the person is turning encryption off here", async () => {
    const seen = { vault: old.keys.kid, vaultEpoch: 1 };
    const push = [change("tasks", "t1", { title: "Plain now" })];
    const run = { ...input(push), account: plain(seen), key: old.keys };
    for (const retired of [[], [{ ...old.end, epoch: 2 }], [old.end]]) {
      const { calls, adapter } = withVault({ retired });
      await expect(adapter.run(run)).rejects.toBeInstanceOf(UnprovenError);
      expect(calls).toHaveLength(0);
    }

    const { adapter } = withVault(
      { retired: [old.end] },
      sync({ cursor: 42, accepted: [{ kind: "tasks", id: "t1", seq: 42 }] })
    );
    const output = await adapter.run({ ...run, turningOff: true });
    // The next vault starts above the one that ended.
    expect(output.state).toEqual({ cursor: 42, vaultEpoch: 2 });
    expect(output.vault).toBeNull();
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
  });

  test("a vault of another key stops a device that holds a key, unless that key ended", async () => {
    const push = [change("tasks", "t1", { title: "Secret" })];
    const seen = { vault: old.keys.kid, vaultEpoch: 1 };
    const run = { ...input(push), account: plain(seen), key: old.keys };
    const swapped = withVault({ header: { ...vault.header, epoch: 2 } });
    await expect(swapped.adapter.run(run)).rejects.toBeInstanceOf(UnprovenError);
    expect(swapped.calls).toHaveLength(0);

    // With the proof it follows, and locks, since it lacks the new key.
    const followed = withVault({ header: { ...vault.header, epoch: 2 }, retired: [old.end] });
    const output = await followed.adapter.run(run);
    expect(output.locked).toBe(true);
    expect(output.state).toMatchObject({ vault: vault.keys.kid, vaultEpoch: 2 });
    expect(followed.calls).toHaveLength(0);
  });
});
