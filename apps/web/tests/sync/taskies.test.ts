import { vaultRetiredPageSize } from "@rsauth/contracts";
import { beforeAll, describe, expect, test } from "@rstest/core";
import { apiRoutes } from "@taskies/contracts";
import { type Account, createTask, listOf } from "@taskies/wasm";
import {
  type Envelope,
  isEnvelope,
  isShared,
  type Memory,
  type NewVault,
  openPart,
  openRecord,
  type RetiredKey,
  sealPart,
  sealRecord,
  type VaultHeader,
  type VaultKeys,
} from "@taskies/wasm/crypto";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { FakeSharing } from "@test/sharing";
import { serverPublicKey, testVault, USER } from "@test/vault";
import { emptySnapshot, syncKey } from "@web/store/types";
import { Groups, SharingRoutes } from "@web/sync/groups";
import { same, TaskiesAdapter } from "@web/sync/taskies";
import {
  type DataKey,
  type Outgoing,
  type RunInput,
  SyncError,
  UnprovenError,
} from "@web/sync/types";
import { TaskiesVault } from "@web/sync/vault";

let vault: ReturnType<typeof testVault>;
/** Another key, which the account does not use. */
let old: { header: VaultHeader; keys: VaultKeys };
const LIST = "p1";
let ownedList: { sharing: FakeSharing; group: string; key: DataKey };

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCrypto();
  vault = testVault();
  old = testVault();
  const sharing = new FakeSharing(USER);
  expect(sharing.save(vault.sharing, vault.header)).toBeUndefined();
  const routes = new SharingRoutes(async (url, init) =>
    authAnswer({ header: vault.header, sharing }, new URL(url), init ?? {})
  );
  const groups = await Groups.load(routes, input([]), vault.keys, "server");
  const group = (await groups.ensureOwnedLists([LIST])).get(LIST);
  if (!group) throw new Error("Missing test list group");
  ownedList = { sharing, group, key: groups.writing(group) };
  groups.free();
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
  endToEndByDefault?: boolean;
  sharing?: FakeSharing;
  retired?: RetiredKey[];
  create?: (body: NewVault) => Response;
  /** Whether the server still holds a copy of the key. */
  closed?: boolean;
  requests?: { method: string; body: unknown }[];
};

const denied = () => json({ error: "Not found", code: "ENTITY_NOT_FOUND" }, 404);

function keyRoutes(vault: FakeVault, url: string, init: RequestInit): Response {
  const method = init.method ?? "GET";
  const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
  vault.requests?.push({ method, body });
  const retired = new URL(url);
  if (retired.pathname.endsWith("/retired")) {
    const after = Number(retired.searchParams.get("after"));
    const items = (vault.retired ?? [])
      .filter(({ epoch }) => epoch > after)
      .slice(0, vaultRetiredPageSize)
      .map((key) => ({ ...key, retiredAt: new Date(0).toISOString() }));
    return json({ items });
  }
  if (url.endsWith("/next")) return json({ data: { epoch: 1 } });
  if (url.endsWith("/server")) return json({ data: { publicKey: serverPublicKey() } });
  if (url.endsWith("/open")) {
    if (vault.closed || !vault.header) {
      return json({ error: "Closed", code: "VAULT_CLOSED" }, 403);
    }
    return json({ data: { kid: vault.header.kid, sealed: "unused" } });
  }
  if (method === "GET") {
    return vault.header
      ? json({ data: vault.header })
      : json({ error: "No vault", code: "VAULT_MISSING" }, 404);
  }
  if (method === "POST" && vault.create) return vault.create(body as NewVault);
  return denied();
}

function authAnswer(vault: FakeVault, url: URL, init: RequestInit): Response {
  if (url.pathname.startsWith("/api/auth/vault")) return keyRoutes(vault, url.href, init);
  if (url.pathname === "/api/auth/setup") {
    return json({ data: { endToEndByDefault: vault.endToEndByDefault ?? false } });
  }
  if (url.pathname === "/api/auth/me") return json({ data: { id: USER } });
  if (!vault.sharing) return denied();
  if (
    url.pathname !== apiRoutes.listKeys &&
    url.pathname !== apiRoutes.cleanListKeys &&
    !url.pathname.startsWith("/api/auth/sharing")
  )
    return denied();
  const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
  return vault.sharing.answer(url, init.method ?? "GET", body, vault.header);
}

type Row = { kind: string; id: string; data: unknown };

/** The server's stored records use the list key when they belong to the test list. */
function sealRow<T extends Row>(row: T): T {
  const { kind, id, data } = row;
  if (!data || typeof data !== "object" || "sealed" in data || "shared" in data) return row;
  if (
    (kind === "projects" || kind === "tasks" || kind === "sections") &&
    listOf(kind, data) === LIST
  ) {
    const { group, key } = ownedList;
    const shared = sealPart(key, "shared", kind, id, data);
    const own = kind === "projects" ? sealPart(vault.keys, "own", kind, id, { group }) : undefined;
    return { ...row, data: { list: LIST, group, shared, own } };
  }
  return { ...row, data: sealRecord(vault.keys, row.kind, row.id, data) };
}

async function stored(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const body = await response.clone().json();
  body.pull = body.pull?.map(sealRow);
  for (const rejected of body.rejected ?? []) {
    if (rejected.current) {
      const { kind, id } = rejected;
      rejected.current = sealRow({ ...rejected.current, kind, id });
    }
  }
  return json(body, response.status);
}

/** A sync request with the records it sends opened, so tests can read them. */
function sent(body: Call["body"]): Call["body"] {
  const push = (body.push as Row[] | undefined)?.map((row) => {
    if (isEnvelope(row.data) && row.data.kid === vault.keys.kid)
      return { ...row, data: openRecord(vault.keys, row.kind, row.id, row.data) };
    if (isShared(row.data) && row.data.group === ownedList.group) {
      return { ...row, data: openPart(ownedList.key, "shared", row.kind, row.id, row.data.shared) };
    }
    return row;
  });
  return push ? { ...body, push } : body;
}

/**
 * A fetch that answers each sync call with the next response, and vault calls from `keys`.
 * `calls` holds sent records opened, `raw` as they went over the wire.
 */
function server(...responses: (Response | Error)[]) {
  return withVault({ header: vault.header, sharing: ownedList.sharing }, ...responses);
}

function withVault(keys: FakeVault, ...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const raw: Call["body"][] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const target = new URL(url);
    if (target.pathname === apiRoutes.listKeys || target.pathname.startsWith("/api/auth/")) {
      return authAnswer(keys, target, init);
    }
    const body: Call["body"] = JSON.parse(String(init.body));
    raw.push(body);
    calls.push({ url, init, body: sent(body) });
    const next = responses.shift();
    if (!next || next instanceof Error) throw next ?? new Error("no response");
    return stored(next);
  };
  return { calls, raw, adapter: new TaskiesAdapter(fetcher) };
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
  const state = { cursor: 40, vault: vault.keys.kid, form: vault.keys.kid };
  return {
    account: { ...ACCOUNT, state },
    key: vault.keys,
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
    const changes = [
      change("tasks", "t1", { projectId: LIST, title: "Mine", createdAt: 1, updatedAt: 9 }),
      change("tasks", "t2", null),
    ];
    for (const { entry } of changes) entry.sourceList = "team";
    await adapter.run(input(changes));
    expect(calls[0]?.body.push).toMatchObject([
      { id: "t1", sourceList: "team", data: { projectId: LIST } },
      { id: "t2", sourceList: "team", data: null },
    ]);
  });

  test.each([404, 405, 501])(
    "reports retirement HTTP %i without sending a normal sync",
    async (status) => {
      const { calls, adapter } = server(json({}, status));
      const batch = input([change("projects", "p", null)]);
      await expect(adapter.retire(batch)).rejects.toThrow(`The server answered ${status}.`);
      expect(calls.map(({ url }) => new URL(url).pathname)).toEqual(["/api/v1/sync/retire"]);
    }
  );

  test("retires with exact bases and keeps the original when the batch is too large", async () => {
    const { calls, adapter } = server(
      json({}, 413),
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
    expect(output.state).toMatchObject({ cursor: 41 });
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

  test("a conflict stores the server's copy; a refused change stays pending", async () => {
    const current = { id: "t1", projectId: LIST, title: "Theirs", createdAt: 1, updatedAt: 20 };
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
    expect(output.remote.tasks?.put).toMatchObject([current]);
    expect(output.meta).toEqual([{ id: syncKey("a1", "tasks", "t1"), seq: 39 }]);
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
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

  test("list members see valid shared rows and a named warning", async () => {
    const owner = new FakeSharing(crypto.randomUUID());
    const ownedVault = testVault(1, owner.user);
    expect(owner.save(ownedVault.sharing, ownedVault.header)).toBeUndefined();
    owner.people.set(USER, { publicKey: vault.sharing.publicKey, open: true });
    const routes = new SharingRoutes(async (url, init) => {
      const target = new URL(url);
      if (target.pathname === "/api/auth/me") return json({ data: { id: owner.user } });
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      return owner.answer(target, init?.method ?? "GET", body, ownedVault.header);
    });
    const groups = await Groups.load(routes, input([]), ownedVault.keys, "server");
    const group = (await groups.ensureOwnedLists(["home"])).get("home");
    if (!group) throw new Error("Missing test list group");
    await groups.admit(group, USER);
    const key = groups.writing(group);
    groups.free();
    const sharing = owner.member(USER, vault.sharing, vault.header);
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
    const record = (kind: string, id: string, body: object, seq: number) => ({
      kind,
      id,
      seq,
      updatedAt: seq,
      data: { list: project.id, group, shared: sealPart(key, "shared", kind, id, body) },
    });
    const { adapter } = withVault(
      { header: vault.header, sharing },
      sync({
        cursor: 48,
        shares: [{ id: project.id, role: "editor", owner: owner.user, group }],
        pull: [
          record("projects", project.id, project, 41),
          ...rows.map((body, index) =>
            record("tasks", body.id === "last" ? "last" : "milk", body, 42 + index)
          ),
        ],
      })
    );
    const output = await adapter.run(input([]));
    const tasks = output.remote.tasks?.put ?? [];
    expect(tasks.map(({ title }) => title)).toEqual(["Milk", "Bread"]);
    expect(tasks[0].labels).toEqual([]);
    expect(tasks[0].reminders).toBeUndefined();
    expect(tasks[0].links).toBeUndefined();
    expect(output.warnings.join(" ")).toContain("Groceries");
  });

  test("pages while more is true; its own accepted records come back as no-ops", async () => {
    const mine = {
      ...createTask({ title: "Mine", projectId: LIST, notes: "", due: null, order: 0 }, "t1", 1),
      updatedAt: 9,
    };
    const { calls, adapter } = server(
      sync({
        cursor: 45,
        accepted: [{ kind: "tasks", id: "t1", seq: 50 }],
        pull: [
          {
            kind: "projects",
            id: LIST,
            data: { id: LIST, name: "P", createdAt: 1, updatedAt: 1 },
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
            data: mine,
            seq: 50,
            updatedAt: 9,
          },
        ],
      })
    );
    const output = await adapter.run(input([change("tasks", "t1", mine)]));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual({ cursor: 45 });
    expect(output.state).toMatchObject({ cursor: 50 });
    expect(output.remote.projects?.put?.map((row) => row.id)).toEqual([LIST]);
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

  test("bounds encrypted pushes by encoded bytes as well as record count", async () => {
    const notes = "日".repeat(25_000);
    const changes = Array.from({ length: 180 }, (_, index) => {
      const id = `large-${index}`;
      const task = createTask(
        { projectId: LIST, title: "Large", notes, due: null, order: 0 },
        id,
        1
      );
      return change("tasks", id, task);
    });
    const { raw, adapter } = server(sync(), sync(), sync());
    await adapter.run(input(changes));
    const sizes = raw.map((body) => Buffer.byteLength(JSON.stringify(body)));
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.every((size) => size <= 16 * 1024 * 1024)).toBe(true);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(16 * 1024 * 1024);
    expect(raw.flatMap(({ push }) => push?.map((row) => (row as { id: string }).id) ?? [])).toEqual(
      changes.map(({ entry }) => entry.record)
    );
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

  test.each([
    ["DATABASE_BUSY", 2_000],
    ["BACKUPS_OFF", undefined],
  ])("uses Retry-After on 503 only for the database wait code %s", async (code, delay) => {
    const { adapter } = server(json({ code, error: "Unavailable" }, 503, { "retry-after": "2" }));
    await expect(adapter.run(input([]))).rejects.toMatchObject({
      status: "error",
      retryAfter: delay,
    });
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
    plain({ vault: vault.keys.kid, form: vault.keys.kid, ...extra });
  const sealed = (kind: string, id: string, data: object): Envelope =>
    sealRecord(vault.keys, kind, id, { id, ...data });
  /** What a device remembers of an account that only its devices can open. */
  const deviceOnly = (kid: string, epoch: number): Memory => ({
    kid,
    epoch,
    verifier: vault.header.verifier,
    access: "end_to_end",
  });

  test("the vault decides: records go out sealed with its key id", async () => {
    const { raw, adapter } = server(
      sync({ cursor: 42, accepted: [{ kind: "tasks", id: "t1", seq: 42 }] })
    );
    const output = await adapter.run(
      input([change("tasks", "t1", { title: "Secret", updatedAt: 9 })])
    );
    const push = raw[0]?.push as { kind: string; data: Envelope }[];
    expect(JSON.stringify(push)).not.toContain("Secret");
    expect(push[0]?.data.kid).toBe(vault.keys.kid);
    expect(openRecord(vault.keys, "tasks", "t1", push[0]?.data)).toEqual({
      id: "t1",
      title: "Secret",
      updatedAt: 9,
    });
    expect(output.done).toEqual([syncKey("a1", "tasks", "t1")]);
    expect(output.state).toMatchObject({ vault: vault.keys.kid, form: vault.keys.kid });
    expect(output.vault).toEqual(vault.header);
    expect(output.memory).toMatchObject({ kid: vault.keys.kid, access: "server" });
  });

  test("a readable record or one moved from another record is refused", async () => {
    const fields = { name: "Mine", createdAt: 1, updatedAt: 1 };
    const rows = [
      {
        kind: "labels",
        id: "t1",
        data: sealed("labels", "t1", fields),
        seq: 43,
        updatedAt: 1,
      },
      {
        kind: "labels",
        id: "t2",
        data: { id: "t2", ...fields, name: "Readable" },
        seq: 44,
        updatedAt: 1,
      },
      // A ciphertext moved to another record fails to open.
      {
        kind: "labels",
        id: "t3",
        data: sealed("labels", "t1", { name: "Moved" }),
        seq: 45,
        updatedAt: 1,
      },
    ];
    const calls: unknown[] = [];
    const adapter = new TaskiesAdapter(async (url, init = {}) => {
      if (new URL(url).pathname.startsWith("/api/auth/")) {
        return keyRoutes({ header: vault.header }, url, init);
      }
      calls.push(init.body);
      return sync({ cursor: 45, pull: rows });
    });
    const output = await adapter.run({ ...input([]), account: on(), key: vault.keys });
    expect(output.remote.labels?.put).toEqual([{ id: "t1", ...fields }]);
    expect(output.warnings.join(" ")).toContain("was refused");
    expect(output.warnings.join(" ")).toContain("could not be decrypted");
    expect(calls).toHaveLength(1);
  });

  test("the first sign-in makes a vault without asking", async () => {
    const requests: { method: string; body: unknown }[] = [];
    let made: NewVault | undefined;
    const fake: FakeVault = {
      requests,
      create: (body) => {
        made = body;
        const { sharing: _, serverKey: __, ...header } = body;
        fake.header = { ...header, epoch: body.epoch ?? 1 } as VaultHeader;
        return json({ data: fake.header }, 201);
      },
    };
    const { raw, adapter } = withVault(fake, sync());
    const output = await adapter.run({
      ...input([]),
      changes: [change("labels", "l1", { name: "Secret", updatedAt: 9 })],
      account: plain(),
      key: undefined,
    });
    expect(made?.serverKey).toBeDefined();
    expect(made?.sharing).toBeDefined();
    expect(output.locked).toBeUndefined();
    expect(output.key?.kid).toBe(made?.kid);
    expect(JSON.stringify(raw)).not.toContain("Secret");
  });

  test("pauses before creating a vault when the server requires encryption setup", async () => {
    const { raw, adapter } = withVault({
      endToEndByDefault: true,
      create: () => {
        throw new Error("An unconfirmed vault must not be sent.");
      },
    });
    await expect(
      adapter.run({ ...input([]), account: plain(), key: undefined })
    ).rejects.toMatchObject({
      status: "locked",
    });
    expect(raw).toHaveLength(0);
  });

  test("without the key, a vault the server cannot open locks the device", async () => {
    const { calls, adapter } = withVault({ header: vault.header, closed: true });
    const output = await adapter.run({
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: plain(),
      key: undefined,
    });
    expect(calls).toHaveLength(0);
    expect(output.locked).toBe(true);
    expect(output.done).toEqual([]);
    expect(output.state).toEqual({ cursor: 40 });
  });

  test("an older vault than a device-only account showed stops sync", async () => {
    const { calls, adapter } = server();
    const error = await adapter
      .run({
        ...input([change("tasks", "t1", { title: "Secret" })]),
        account: on(),
        memory: deviceOnly(vault.keys.kid, 2),
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: "error" });
    expect(String(error)).toContain("do not match, this device's key");
    expect(calls).toHaveLength(0);
  });

  test("a vault whose seal does not verify stops sync", async () => {
    const slots = vault.header.slots.map((slot) => ({ ...slot, label: "Changed" }));
    const { calls, adapter } = withVault({ header: { ...vault.header, slots } });
    await expect(adapter.run({ ...input([]), account: on() })).rejects.toMatchObject({
      status: "error",
    });
    expect(calls).toHaveLength(0);
  });

  test("a record of a key this device does not have is skipped with a warning", async () => {
    const page = () =>
      sync({
        cursor: 42,
        pull: [
          {
            kind: "tasks",
            id: "t1",
            data: sealRecord(old.keys, "tasks", "t1", { id: "t1", title: "A" }),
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
    const output = await adapter.run(input([]));
    // The vault was read again in case the key had changed.
    expect(calls.map((call) => call.body.cursor)).toEqual([40, 40]);
    expect(output.locked).toBeUndefined();
    expect(output.remote.labels?.put).toEqual([
      { id: "l1", name: "New", createdAt: 1, updatedAt: 1 },
    ]);
    expect(output.warnings.join(" ")).toContain("no key for it");
    expect(output.state).toMatchObject({ cursor: 42 });
  });

  test("changes refused after a key rotation go out again next time", async () => {
    const { adapter } = server(
      sync({
        cursor: 50,
        rejected: [
          { kind: "labels", id: "l1", reason: "invalid", code: "ENCRYPTION_KEY_REPLACED" },
        ],
      })
    );
    const output = await adapter.run(input([change("labels", "l1", { name: "Old key" })]));
    expect(output.done).toEqual([]);
    expect(output.warnings).toEqual([]);
  });

  test("a device-only account asks before it follows a vault that hid or changed its key", async () => {
    const run = {
      ...input([change("tasks", "t1", { title: "Secret" })]),
      account: plain({ vault: old.keys.kid }),
      key: old.keys,
      memory: deviceOnly(old.keys.kid, 1),
    };
    for (const header of [undefined, { ...vault.header, epoch: 2 }]) {
      const { calls, adapter } = withVault({ header });
      await expect(adapter.run(run)).rejects.toBeInstanceOf(UnprovenError);
      expect(calls).toHaveLength(0);
    }
  });
});

test("reads retired keys beyond the first RSAuth page", async () => {
  const keys = Array.from({ length: vaultRetiredPageSize + 1 }, (_, index) => ({
    kid: `retired-${index}`,
    epoch: index + 1,
  }));
  const requests: string[] = [];
  const routes = new TaskiesVault(async (url, init) => {
    requests.push(new URL(url).search);
    return keyRoutes({ retired: keys }, url, init ?? {});
  });
  const retired = await routes.retired({ account: ACCOUNT, secret: "session" });
  expect(retired.map(({ kid, epoch }) => ({ kid, epoch }))).toEqual(keys);
  expect(requests).toEqual(["", `?after=${vaultRetiredPageSize}`]);
});
