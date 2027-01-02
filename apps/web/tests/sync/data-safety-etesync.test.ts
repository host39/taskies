import { beforeAll, expect, test } from "@rstest/core";
import { itemBody, newSalt, readItems, readLogin, signupBody } from "@taskies/wasm/etesync";
import { loadTestCaldav, loadTestDomain, loadTestEtesync } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { EtesyncAdapter, readState } from "@web/sync/etesync";
import type { Fetch } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCaldav();
  await loadTestEtesync();
});

type Value = null | boolean | number | string | Uint8Array | Value[] | { [key: string]: Value };

/** As much MessagePack as the Etebase bodies use. */
function decode(bytes: Uint8Array): Value {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const take = (length: number) => {
    at += length;
    return bytes.slice(at - length, at);
  };
  const text = (length: number) => new TextDecoder().decode(take(length));
  const list = (length: number): Value[] => Array.from({ length }, () => read());
  const map = (length: number) =>
    Object.fromEntries(Array.from({ length }, () => [String(read()), read()]));
  const size = (width: number) => {
    const value =
      width === 1 ? view.getUint8(at) : width === 2 ? view.getUint16(at) : view.getUint32(at);
    at += width;
    return value;
  };
  function read(): Value {
    const tag = size(1);
    if (tag < 0x80) return tag;
    if (tag < 0x90) return map(tag & 15);
    if (tag < 0xa0) return list(tag & 15);
    if (tag < 0xc0) return text(tag & 31);
    if (tag === 0xc0) return null;
    if (tag === 0xc2 || tag === 0xc3) return tag === 0xc3;
    if (tag >= 0xc4 && tag <= 0xc6) return take(size(1 << (tag - 0xc4)));
    if (tag >= 0xcc && tag <= 0xce) return size(1 << (tag - 0xcc));
    if (tag >= 0xd9 && tag <= 0xdb) return text(size(1 << (tag - 0xd9)));
    if (tag === 0xdc || tag === 0xdd) return list(size(tag === 0xdc ? 2 : 4));
    if (tag === 0xde || tag === 0xdf) return map(size(tag === 0xde ? 2 : 4));
    throw new Error(`MessagePack tag ${tag.toString(16)}`);
  }
  return read();
}

function encode(value: Value): Uint8Array {
  const out: number[] = [];
  const four = (length: number) => [24, 16, 8, 0].map((shift) => (length >>> shift) & 255);
  const write = (item: Value): void => {
    if (item === null) out.push(0xc0);
    else if (typeof item === "boolean") out.push(item ? 0xc3 : 0xc2);
    else if (typeof item === "number") out.push(0xce, ...four(item));
    else if (typeof item === "string") {
      const bytes = new TextEncoder().encode(item);
      out.push(0xdb, ...four(bytes.length), ...bytes);
    } else if (item instanceof Uint8Array) out.push(0xc6, ...four(item.length), ...item);
    else if (Array.isArray(item)) {
      out.push(0xdd, ...four(item.length));
      item.forEach(write);
    } else {
      const entries = Object.entries(item);
      out.push(0xdf, ...four(entries.length));
      for (const [key, entry] of entries) {
        write(key);
        write(entry);
      }
    }
  };
  write(value);
  return Uint8Array.from(out);
}

type Item = { uid: string; content: { uid: string; deleted: boolean } } & Record<string, Value>;
type List = {
  stored: { [key: string]: Value; item: Item };
  stoken: number;
  items: Map<string, { item: Item; stoken: number }>;
};

/** An Etebase server as far as the adapter uses one. */
class Server {
  lists = new Map<string, List>();
  private stoken = 0;
  /** Loses the connection before the nth task write from now. */
  failAt = Number.POSITIVE_INFINITY;
  beforeDelete?: () => void;
  loseCreateResponse = false;
  conflictReadStatus?: number;

  write(list: List, item: Item): void {
    list.items.set(item.uid, { item, stoken: ++this.stoken });
  }

  readonly fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace("/api/v1/", "");
    const body = init?.body ? (decode(init.body as Uint8Array) as Record<string, Value>) : {};
    const since = Number(url.searchParams.get("stoken") ?? 0);
    const answer = (value: Value, status = 200) =>
      new Response(encode(value) as BodyInit, { status });
    if (path === "collection/list_multi/") {
      const data = [...this.lists.values()]
        .filter((list) => list.stoken > since)
        .map(({ stored }) => ({
          ...stored,
          accessLevel: 1,
          item: { ...stored.item, etag: stored.item.content.uid },
        }));
      return answer({ data, stoken: String(this.stoken), done: true });
    }
    if (path === "collection/") {
      const stored = body as List["stored"];
      this.lists.set(stored.item.uid, { stored, stoken: ++this.stoken, items: new Map() });
      if (this.loseCreateResponse) throw new TypeError("Failed to fetch");
      return answer({}, 201);
    }
    const itemPath = /^collection\/([^/]+)\/item\/([^/]+)\/$/.exec(path);
    if (itemPath && itemPath[2] !== "transaction") {
      if (this.conflictReadStatus) return answer({}, this.conflictReadStatus);
      const item = this.lists.get(itemPath[1])?.items.get(itemPath[2])?.item;
      return item ? answer({ ...item, etag: item.content.uid }) : answer({}, 404);
    }
    const [, uid = "", transaction] =
      /^collection\/([^/]+)\/item\/(transaction\/)?$/.exec(path) ?? [];
    const list = this.lists.get(uid);
    if (!list) return answer({ code: "not_found", detail: path }, 404);
    if (!transaction) {
      const data = [...list.items.values()]
        .filter((row) => row.stoken > since)
        .map(({ item }) => ({ ...item, etag: item.content.uid }));
      return answer({ data, stoken: String(this.stoken), done: true });
    }
    if (--this.failAt < 0) throw new TypeError("Failed to fetch");
    for (const item of body.items as Item[]) {
      if (item.uid === uid) continue;
      if (item.content.deleted) this.beforeDelete?.();
      const previous = list.items.get(item.uid)?.item;
      if (previous && item.etag !== previous.content.uid) return answer({}, 409);
      this.write(list, item);
    }
    return answer({});
  };
}

async function setup() {
  const server = new Server();
  const mainKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const signup = decode(signupBody(mainKey, "kim", "kim@example.com", newSalt())) as {
    encryptedContent: Uint8Array;
  };
  const session = readLogin(
    mainKey,
    encode({ token: "t", user: { username: "kim", encryptedContent: signup.encryptedContent } })
  );
  const secret = JSON.stringify({ token: session.token, accountKey: session.accountKey, mainKey });
  return { ...(await device(server, secret)), server, accountKey: session.accountKey, secret };
}

async function device(server: Server, secret: string) {
  const store = new MemoryStore();
  let clock = 1_000;
  const workspace = await Workspace.open(store, () => clock++);
  const sync = await Sync.open(
    workspace,
    store,
    { etesync: new EtesyncAdapter(server.fetch) },
    { now: () => clock }
  );
  const account = await sync.addAccount(
    {
      kind: "etesync",
      name: "EteSync",
      url: "https://etesync.example.com",
      username: "kim",
      order: 0,
    },
    secret
  );
  expect(sync.getState().status[account.id]?.status).toBe("synced");

  return { store, workspace, sync, account };
}

test("a first sync that stops half way does not make a second project", async () => {
  const { server, workspace, sync, account } = await setup();
  // A local project with three tasks moves into the account; the connection ends after one.
  const project = await workspace.addProject({ name: "Garden", account: "" });
  const section = await workspace.addSection(project.id, "Spring");
  for (const title of ["Mow", "Weed", "Water"]) {
    await workspace.addTask({ title, projectId: project.id, sectionId: section.id });
  }
  await workspace.moveToAccount(project.id, account.id);
  server.failAt = 1;
  await sync.run(account.id);
  expect(sync.getState().status[account.id]?.status).toBe("error");
  server.failAt = Number.POSITIVE_INFINITY;
  const mow = workspace.getState().tasks.find((task) => task.title === "Mow");
  await workspace.updateTask(mow?.id ?? "", { notes: "Keep the edges" });
  await sync.run(account.id);
  expect(sync.getState().status[account.id]?.status).toBe("synced");

  const state = workspace.getState();
  const named = (id: string) =>
    state.projects.filter((row) => row.id === id).map((row) => row.name)[0];
  expect({
    projects: state.projects.filter((row) => !row.inbox).map((row) => row.name),
    lists: server.lists.size,
    tasks: state.tasks.map((task) => [
      task.title,
      named(task.projectId),
      task.projectId === project.id,
      task.sectionId === section.id,
    ]),
    notes: state.tasks.map((task) => task.notes),
  }).toEqual({
    projects: ["Garden"],
    lists: 1,
    tasks: ["Mow", "Weed", "Water"].map((title) => [title, "Garden", true, true]),
    notes: ["Keep the edges", "", ""],
  });
});

test("reuses the collection when its creation response is lost", async () => {
  const { server, store, workspace, sync, account } = await setup();
  const project = await workspace.addProject({ name: "One project", account: account.id });
  const task = await workspace.addTask({ title: "Keep me", projectId: project.id });
  server.loseCreateResponse = true;
  await sync.run(account.id);
  expect(server.lists.size).toBe(1);
  expect((await store.loadDevice()).outbox.map(({ record }) => record)).toEqual([task.id]);
  server.loseCreateResponse = false;

  await sync.run(account.id);
  expect(server.lists.size).toBe(1);
  expect(
    workspace
      .getState()
      .projects.filter(({ inbox }) => !inbox)
      .map(({ id }) => id)
  ).toEqual([project.id]);
  expect([...server.lists.values()][0].items.size).toBe(1);
  expect((await store.loadDevice()).outbox).toEqual([]);
});

test.each([false, true])(
  "moves between EteSync projects in either list order (%s)",
  async (reverse) => {
    const { server, store, workspace, sync, account, secret } = await setup();
    const first = await workspace.addProject({ name: "First", account: account.id });
    const second = await workspace.addProject({ name: "Second", account: account.id });
    const [source, destination] = reverse ? [second, first] : [first, second];
    const task = await workspace.addTask({ title: "Keep me", projectId: source.id });
    await sync.run(account.id);
    const [firstList, secondList] = [...server.lists.values()];
    const [origin, target] = reverse ? [secondList, firstList] : [firstList, secondList];
    const live = (list: List) =>
      [...list.items.values()].filter(({ item }) => !item.content.deleted);
    expect(live(origin)).toHaveLength(1);
    expect(live(target)).toHaveLength(0);
    const observer = await device(server, secret);
    const observerDestination = observer.workspace
      .getState()
      .projects.find(({ name }) => name === destination.name);
    expect(observerDestination).toBeDefined();
    expect(observer.workspace.getState().tasks.find(({ id }) => id === task.id)).toBeDefined();

    await workspace.moveTask(task.id, { projectId: destination.id });
    server.failAt = 1;
    await sync.run(account.id);
    expect(live(origin)).toHaveLength(1);
    expect(live(target)).toHaveLength(1);
    expect((await store.loadDevice()).outbox.map(({ record }) => record)).toEqual([task.id]);

    server.failAt = Number.POSITIVE_INFINITY;
    await sync.run(account.id);
    expect(live(origin)).toHaveLength(0);
    expect(live(target)).toHaveLength(1);
    expect((await store.loadDevice()).outbox).toEqual([]);
    expect(workspace.getState().tasks.find(({ id }) => id === task.id)?.projectId).toBe(
      destination.id
    );
    await observer.sync.run(observer.account.id);
    expect(observer.workspace.getState().tasks.find(({ id }) => id === task.id)?.projectId).toBe(
      observerDestination?.id
    );
  }
);

test.each([false, true])(
  "keeps a concurrently edited source copy during a move (%s)",
  async (duringDelete) => {
    const { server, store, workspace, sync, account, accountKey } = await setup();
    const source = await workspace.addProject({ name: "First", account: account.id });
    const destination = await workspace.addProject({ name: "Second", account: account.id });
    const task = await workspace.addTask({ title: "Keep me", projectId: source.id });
    await sync.run(account.id);
    const localLists = readState(
      sync.getState().accounts.find(({ id }) => id === account.id)?.state
    ).lists;
    const sourceState = localLists.find(({ projectId }) => projectId === source.id);
    if (!sourceState) throw new Error("Missing source state");
    const origin = server.lists.get(sourceState.uid);
    if (!origin) throw new Error("Missing source list");
    const original = [...origin.items.values()][0].item;
    const originalContent = readItems(
      accountKey,
      sourceState.key,
      encode({ data: [original], done: true })
    ).items[0].content;
    if (!originalContent) throw new Error("Missing source content");
    const edit = itemBody(accountKey, sourceState.key, {
      uid: original.uid,
      etag: original.content.uid,
      content: originalContent.replace("Keep me", "Remote change"),
      name: task.id,
      mtime: 2_000,
    });
    const { items } = decode(edit.body) as { items: Item[] };
    const write = () => {
      server.beforeDelete = undefined;
      server.write(origin, items[0]);
    };

    await workspace.moveTask(task.id, { projectId: destination.id });
    if (duringDelete) server.beforeDelete = write;
    else write();
    await sync.run(account.id);
    await sync.run(account.id);
    const stored = origin.items.get(original.uid)?.item;
    expect(stored?.content.uid).toBe(edit.etag);
    expect(stored?.content.deleted).toBe(false);
    expect((await store.loadDevice()).outbox.map(({ record }) => record)).toEqual([task.id]);
    expect(sync.getState().status[account.id]?.message).toContain("original list");
  }
);
