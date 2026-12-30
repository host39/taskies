import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import { apiRoutes } from "@taskies/contracts";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import type { DeviceChange } from "@web/store/types";
import { identityKey, readIdentity } from "@web/sync/account-identity";
import { Sync } from "@web/sync/engine";
import { complete } from "@web/sync/signin";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const URL = "https://taskies.example";
const input = { name: "Work", url: URL, order: 0 };
const alice = {
  id: "alice-subject",
  username: "alice",
  displayName: "Alice Owner",
  pending: false,
};
const bob = { id: "bob-subject", username: "bob", displayName: "Bob Member", pending: false };
const session = (token: string, user: typeof alice) => ({
  token,
  user,
  expiresAt: "2030-01-01T00:00:00Z",
});

beforeAll(loadTestDomain);
afterEach(() => {
  rstest.unstubAllGlobals();
});

function gate() {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function fixture() {
  const store = new MemoryStore();
  const pulls: Array<{ token?: string; ids: string[] }> = [];
  const lookups: string[] = [];
  const logouts: string[] = [];
  const adapter: Adapter = {
    run: async ({ changes, secret }) => {
      pulls.push({ token: secret, ids: changes.map(({ entry }) => entry.record) });
      return { state: { cursor: 87 }, remote: {}, meta: [], done: [], warnings: [] };
    },
  };
  const lookup = new Map([
    ["original", alice],
    ["renewed", { ...alice, displayName: "Alice Updated" }],
    ["other", bob],
  ]);
  let beforeLookup = (_token: string): Promise<void> => Promise.resolve();
  rstest.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    if (url === URL + apiRoutes.me) {
      lookups.push(token);
      await beforeLookup(token);
      const user = lookup.get(token);
      return user ? Response.json({ data: user }) : new Response(null, { status: 401 });
    }
    if (url === URL + apiRoutes.logout) {
      logouts.push(token);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request to ${url}`);
  });
  const open = async () => {
    const workspace = await Workspace.open(store);
    const sync = await Sync.open(workspace, store, { taskies: adapter });
    return { workspace, sync };
  };
  const pauseLookup = (token: string) => {
    const started = gate();
    const resumed = gate();
    beforeLookup = async (value) => {
      if (value !== token) return;
      started.open();
      await resumed.wait;
    };
    return { started: started.wait, resume: resumed.open };
  };
  return { ...(await open()), store, pulls, lookups, logouts, open, pauseLookup };
}

test("remembers the signed-in person and lets the same person reconnect after reload", async () => {
  const { sync, store, pulls, open } = await fixture();
  const account = await sync.connectTaskies(input, "original");
  expect(sync.identityName(account.id)).toBe("Alice Owner");

  await sync.signOutAccount(account.id);
  sync.stop();
  const restarted = (await open()).sync;
  expect(restarted.identityName(account.id)).toBe("Alice Owner");
  expect(restarted.secret(account.id)).toBeUndefined();

  await restarted.setSecret(account.id, "renewed", URL);
  expect(restarted.identityName(account.id)).toBe("Alice Updated");
  expect(restarted.account(account.id)?.state).toEqual({ cursor: 87 });
  expect(pulls.at(-1)?.token).toBe("renewed");
  expect((await store.loadDevice()).accounts).toHaveLength(1);
});

test("keeps the typed vault place when the server profile or sidebar label changes", async () => {
  const { sync, store } = await fixture();
  const { id } = await sync.connectTaskies(input, "original", {
    method: "password",
    username: " Alice ",
  });
  await sync.renameAccount(id, "Home");
  await sync.setSecret(id, "renewed", URL);
  const row = (await store.loadDevice()).secrets.find(({ id: key }) => key === identityKey(id));
  expect(readIdentity(row?.secret)).toMatchObject({ name: "Alice Updated", vaultName: "alice" });
});

test("two tabs cannot claim the same named provider place for different accounts", async () => {
  const { sync, store, open } = await fixture();
  const other = (await open()).sync;
  const claims = await Promise.allSettled([
    sync.connectTaskies(input, "original", { method: "oidc" }),
    other.connectTaskies(input, "other", { method: "oidc" }),
  ]);
  expect(claims.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect((await store.loadDevice()).accounts).toHaveLength(1);
});

test("rejects a different person in direct, OpenID Connect, and email sign-in without changing local data", async () => {
  const { sync, store, pulls, workspace } = await fixture();
  const { id } = await sync.connectTaskies(input, "original");
  await sync.signOutAccount(id);
  const project = await workspace.addProject({ name: "Private", account: id });
  await workspace.addTask({ title: "Keep my unsent work", projectId: project.id });
  const before = await store.loadDevice();
  const tasks = workspace.snapshot();
  expect(before.outbox.length).toBeGreaterThan(0);
  pulls.length = 0;

  await expect(sync.setSecret(id, "other", URL)).rejects.toThrow("Alice Owner");
  for (const method of ["oidc", "email"] as const) {
    await expect(
      complete(sync, {
        server: URL,
        intent: { kind: "again", account: id },
        session: session("other", bob),
        method,
      })
    ).rejects.toThrow("Alice Owner");
  }
  expect(pulls).toEqual([]);
  expect(await store.loadDevice()).toEqual(before);
  expect(workspace.snapshot()).toEqual(tasks);

  const added = await sync.connectTaskies({ ...input, name: "Bob" }, "other");
  expect(added.id).not.toBe(id);
  expect(sync.identityName(added.id)).toBe("Bob Member");
  expect(pulls).toEqual([{ token: "other", ids: [] }]);
  expect((await store.loadDevice()).outbox).toEqual(before.outbox);
});

test("a missing identity cannot be inferred from a valid session, even at sign-out", async () => {
  const { sync, workspace, store, lookups, logouts, pulls, open } = await fixture();
  const { id } = await sync.connectTaskies(input, "original");
  const project = await workspace.addProject({ name: "Private", account: id });
  await workspace.addTask({ title: "Unsent task", projectId: project.id });
  await store.write({}, { secrets: { delete: [identityKey(id)] } });
  const before = await store.loadDevice();
  lookups.length = 0;
  pulls.length = 0;
  await expect(sync.setSecret(id, "renewed")).rejects.toThrow("original sign-in");
  await expect(sync.setSecret(id, "other")).rejects.toThrow("original sign-in");
  expect(await store.loadDevice()).toEqual(before);
  expect(sync.secret(id)).toBe("original");

  sync.stop();
  const restarted = (await open()).sync;
  await restarted.signOutAccount(id);
  expect(restarted.secret(id)).toBeUndefined();
  expect(logouts).toEqual(["original"]);
  expect((await store.loadDevice()).secrets.some((row) => row.id === identityKey(id))).toBe(false);
  expect(lookups).toEqual([]);
  expect(pulls).toEqual([]);
});

test("rejects a redirected sign-in from another configured server without looking up its token", async () => {
  const { sync, store, lookups } = await fixture();
  const { id } = await sync.connectTaskies(input, "original");
  const before = await store.loadDevice();
  lookups.length = 0;
  await expect(sync.setSecret(id, "renewed", "https://other.example")).rejects.toThrow(
    "Alice Owner"
  );
  expect(lookups).toEqual([]);
  expect(await store.loadDevice()).toEqual(before);
});

test("does not apply a Taskies sign-in to a different kind of connection", async () => {
  const { sync, store, lookups } = await fixture();
  const { id } = await sync.addAccount(
    { ...input, kind: "caldav", username: "alice" },
    "calendar-password"
  );
  const before = await store.loadDevice();
  await expect(sync.setSecret(id, "renewed", URL)).rejects.toThrow("no longer available");
  expect(lookups).toEqual([]);
  expect(await store.loadDevice()).toEqual(before);
});

for (const [label, change] of [
  ["session", (id: string) => ({ secrets: { put: [{ id, secret: "other-tab" }] } })],
  [
    "identity binding",
    (id: string) => ({ secrets: { put: [{ id: identityKey(id), secret: "new-binding" }] } }),
  ],
  ["account", (id: string) => ({ accounts: { delete: [id] } })],
] satisfies [string, (id: string) => DeviceChange][]) {
  test(`rejects a replacement when another tab changed the ${label} during verification`, async () => {
    const { sync, store, pulls, pauseLookup } = await fixture();
    const { id } = await sync.connectTaskies(input, "original");
    const lookup = pauseLookup("renewed");
    pulls.length = 0;
    const signingIn = sync.setSecret(id, "renewed");
    await lookup.started;
    await store.write({}, change(id));
    const before = await store.loadDevice();
    lookup.resume();

    await expect(signingIn).rejects.toThrow("changed while you were signing in");
    expect(await store.loadDevice()).toEqual(before);
    expect(pulls).toEqual([]);
  });
}
