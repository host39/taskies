import { afterEach, beforeAll, beforeEach, expect, rstest, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { BrowserKeys } from "@web/sync/browser-keys";
import { Sync } from "@web/sync/engine";
import { type Adapter, SyncError } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";
import { IDBFactory } from "fake-indexeddb";

beforeAll(loadTestDomain);

const server = "https://tasks.example";
const first = { kid: "first", key: "sample" };
const second = { kid: "second", key: "next" };
const tabs = [new BrowserKeys(), new BrowserKeys()];
const [left, right] = tabs;

beforeEach(() => {
  rstest.stubGlobal("indexedDB", new IDBFactory());
});

afterEach(() => {
  for (const tab of tabs) tab.close();
  rstest.unstubAllGlobals();
});

test("a replacement survives stale saves and is dropped while remaining signed in", async () => {
  const open = (tab: BrowserKeys) => tab.open("device", server, "alice", () => {});
  expect(await open(left)).toBeUndefined();
  await left.save("device", first);
  expect(await open(right)).toEqual(first);
  await right.save("device", second);
  await left.save("device", first);
  expect(await open(left)).toEqual(second);
  await right.drop("device");
  expect(await open(left)).toBeUndefined();
  await right.save("device", second);
  expect(await open(left)).toEqual(second);
});

test("accounts on the same server stay unlocked independently", async () => {
  const other = "https://other.example";
  let resolve!: () => void;
  const ended = new Promise<void>((end) => {
    resolve = end;
  });
  await left.open("alice", server, "alice", () => {});
  await left.open("other", other, "alice", () => {});
  await left.save("alice", first);
  await left.save("other", first);
  expect(await right.open("bob", server, "bob", () => {})).toBeUndefined();
  await right.save("bob", second);
  expect(await right.open("alice", server, "alice", resolve)).toEqual(first);
  await left.end("alice");
  await ended;
  await right.save("alice", first);
  expect(await right.open("alice", server, "alice", () => {})).toBeUndefined();
  expect(await right.open("bob", server, "bob", () => {})).toEqual(second);
  expect(await right.open("other", other, "alice", () => {})).toEqual(first);
});

test("starting without one session keeps the other account open on the same server", async () => {
  rstest.stubGlobal("fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    const user =
      new Headers(init?.headers).get("authorization") === "Bearer alice" ? "alice" : "bob";
    return Response.json({ data: { id: user, username: user, displayName: user, pending: false } });
  });
  const store = new MemoryStore();
  const taskies: Adapter = {
    run: async ({ secret }) => {
      const key = secret === "alice" ? first : second;
      return {
        remote: {},
        meta: [],
        done: [],
        warnings: [],
        key,
        state: { cursor: 1, vault: key.kid },
      };
    },
  };
  const open = async () => Sync.open(await Workspace.open(store), store, { taskies });
  const sync = await open();
  const alice = await sync.connectTaskies({ name: "Work", url: server, order: 0 }, "alice");
  const bob = await sync.connectTaskies({ name: "Home", url: server, order: 1 }, "bob");
  expect(sync.encryption(alice.id).unlocked).toBe(true);
  expect(sync.encryption(bob.id).unlocked).toBe(true);
  sync.stop();

  await store.write({}, { secrets: { delete: [alice.id] } });
  const again = await open();
  expect(again.encryption(alice.id).unlocked).toBe(false);
  expect(again.encryption(bob.id).unlocked).toBe(true);
  expect(await right.open(alice.id, server, "alice", () => {})).toBeUndefined();
  expect(await right.open(bob.id, server, "bob", () => {})).toEqual(second);
  again.stop();
});

async function account() {
  rstest.stubGlobal("fetch", async () =>
    Response.json({
      data: { id: "alice", username: "alice", displayName: "Alice", pending: false },
    })
  );
  const store = new MemoryStore();
  const taskies: Adapter = {
    run: async () => ({
      remote: {},
      meta: [],
      done: [],
      warnings: [],
      key: first,
      state: { cursor: 1, vault: first.kid },
    }),
  };
  const open = async () => Sync.open(await Workspace.open(store), store, { taskies });
  const sync = await open();
  const { id } = await sync.connectTaskies({ name: "Work", url: server, order: 0 }, "session");
  expect(sync.encryption(id).unlocked).toBe(true);
  expect((await store.loadDevice()).secrets.map((row) => row.id)).not.toContain(`e2ee:${id}`);
  sync.stop();
  return { store, taskies, open, id };
}

test("a server-ended session clears the key before a device can reopen offline", async () => {
  const { taskies, open, id } = await account();
  const sync = await open();
  expect(sync.encryption(id).unlocked).toBe(true);
  taskies.run = async () => {
    throw new SyncError("Signed out.", "signedOut");
  };
  await sync.run(id);
  expect(sync.encryption(id).unlocked).toBe(false);
  expect(sync.hasSecret(id)).toBe(false);
  expect(await right.open(id, server, "alice", () => {})).toBeUndefined();
  sync.stop();
});

test("starting without a session drops both the kept key and obsolete plaintext row", async () => {
  const { store, open, id } = await account();
  await store.write(
    {},
    { secrets: { delete: [id], put: [{ id: `e2ee:${id}`, secret: JSON.stringify(first) }] } }
  );
  const sync = await open();
  expect(sync.encryption(id).unlocked).toBe(false);
  expect((await store.loadDevice()).secrets.map((row) => row.id)).not.toContain(`e2ee:${id}`);
  expect(await right.open(id, server, "alice", () => {})).toBeUndefined();
  sync.stop();
});

test("sign-out clears a second open tab without another sync", async () => {
  const { open, id } = await account();
  const original = await open();
  const tab = await open();
  const ended = new Promise<void>((resolve) => {
    const unsubscribe = original.subscribe(() => {
      if (original.hasSecret(id)) return;
      unsubscribe();
      resolve();
    });
  });
  await tab.signOutAccount(id);
  await ended;
  expect(original.encryption(id).unlocked).toBe(false);
  expect(tab.encryption(id).unlocked).toBe(false);
  expect(await right.open(id, server, "alice", () => {})).toBeUndefined();
  original.stop();
  tab.stop();
});

test("without browser storage a key stays in memory only", async () => {
  rstest.stubGlobal("indexedDB", undefined);
  const { open, id } = await account();
  const again = await open();
  expect(again.encryption(id).unlocked).toBe(false);
  again.stop();
});

test.each([false, true])(
  "a stale tab leaves a newer session intact with an in-flight request: %s",
  async (inFlight) => {
    const { open, taskies, store, id } = await account();
    const old = await open();
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    let finish!: () => void;
    const reply = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const credentials: (string | undefined)[] = [];
    taskies.run = async ({ secret }) => {
      credentials.push(secret);
      start();
      await reply;
      throw new SyncError("Signed out.", "signedOut");
    };
    const running = inFlight ? old.run(id) : undefined;
    if (inFlight) await started;
    await store.write({}, { secrets: { put: [{ id, secret: "renewed" }] } });
    const current = await open();
    finish();
    await (running ?? old.run(id));
    expect(credentials).toEqual(inFlight ? ["session"] : []);
    expect(old.encryption(id).unlocked).toBe(false);
    expect(current.encryption(id).unlocked).toBe(true);
    expect((await store.loadDevice()).secrets.find((row) => row.id === id)?.secret).toBe("renewed");
    expect(await right.open(id, server, "alice", () => {})).toEqual(first);
    old.stop();
    current.stop();
  }
);
