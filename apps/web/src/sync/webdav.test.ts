import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  type Account,
  createInbox,
  createProject,
  createTask,
  type Project,
  type Task,
} from "@taskies/wasm";
import { emptySnapshot, type Kind, type Snapshot, syncKey } from "@web/store/types";
import type { Outgoing, RunInput, RunOutput } from "@web/sync/types";
import { connect, readState, WebdavAdapter } from "@web/sync/webdav";
import { loadTestDomain, loadTestWebdav } from "@web/testing/domain";
import { memoryDav, rewrite } from "@web/testing/webdav";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestWebdav();
});

const NOW = Date.UTC(2026, 11, 13, 9, 30);
const URL = "https://dav.example.com/files/sam/Taskies";
const ROOT = "/files/sam/Taskies";

const account = (state: unknown = null): Account => ({
  id: "w1",
  kind: "webdav",
  name: "Nextcloud",
  url: URL,
  username: "sam",
  state,
  order: 0,
  createdAt: 1,
  updatedAt: 1,
});

const project = (): Project => ({
  ...createProject({ name: "Home", order: 1 }, "home", 1),
  account: "w1",
});

const task = (title: string, at = NOW): Task =>
  createTask({ projectId: "home", title, notes: "", due: null, order: 1 }, "t1", at);

function change(kind: Kind, id: string, data: unknown): Outgoing {
  return {
    entry: { id: syncKey("w1", kind, id), account: "w1", kind, record: id, version: 1 },
    data: data as Outgoing["data"],
  };
}

function input(state: unknown, changes: Outgoing[], snapshot?: Partial<Snapshot>): RunInput {
  return {
    account: account(state),
    secret: "secret",
    changes,
    meta: new Map(),
    snapshot: { ...emptySnapshot(), projects: [createInbox("inbox", 1)], ...snapshot },
    now: NOW,
  };
}

function setup() {
  const dav = memoryDav();
  for (const folder of ["/files/", "/files/sam/"]) dav.folders.add(folder);
  return dav;
}

describe("WebDAV adapter", () => {
  test("makes the folders, uploads records and another device pulls them", async () => {
    const dav = setup();
    const adapter = new WebdavAdapter(dav.fetcher);
    const home = project();
    const first = await adapter.run(
      input(null, [change("projects", "home", home), change("tasks", "t1", task("Water plants"))])
    );
    expect(dav.folders.has(`${ROOT}/tasks/`)).toBe(true);
    expect(dav.folders.has(`${ROOT}/files/`)).toBe(true);
    expect(first.done.sort()).toEqual([
      syncKey("w1", "projects", "home"),
      syncKey("w1", "tasks", "t1"),
    ]);
    const file = JSON.parse(new TextDecoder().decode(dav.files.get(`${ROOT}/tasks/t1.json`)?.body));
    expect(file).toMatchObject({ taskies: 1, kind: "tasks", data: { title: "Water plants" } });

    // A second device with an empty state pulls both records.
    const second = await adapter.run(input(null, []));
    expect(second.remote.projects?.put?.map((row) => row.id)).toEqual(["home"]);
    expect(second.remote.tasks?.put?.map((row) => row.title)).toEqual(["Water plants"]);
    // The next run with the stored state fetches nothing.
    dav.log.length = 0;
    await adapter.run(input(second.state, []));
    expect(dav.log.filter((line) => line.startsWith("GET"))).toEqual([]);
  });

  test("a change from another client comes in and a deleted file deletes the record", async () => {
    const dav = setup();
    const adapter = new WebdavAdapter(dav.fetcher);
    const first = await adapter.run(input(null, [change("tasks", "t1", task("Old"))]));
    const path = `${ROOT}/tasks/t1.json`;
    const later = { ...task("New"), updatedAt: NOW + 1000 };
    rewrite(
      dav,
      path,
      JSON.stringify({ taskies: 1, kind: "tasks", updatedAt: NOW + 1000, data: later })
    );
    const changed = await adapter.run(input(first.state, []));
    expect(changed.remote.tasks?.put?.map((row) => row.title)).toEqual(["New"]);
    dav.files.delete(path);
    const deleted = await adapter.run(input(changed.state, []));
    expect(deleted.remote.tasks?.delete).toEqual(["t1"]);
    expect(readState(deleted.state).items).toEqual({});
  });

  test("the later change wins a conflict, the server's copy on a newer edit", async () => {
    const dav = setup();
    const adapter = new WebdavAdapter(dav.fetcher);
    const first = await adapter.run(input(null, [change("tasks", "t1", task("Mine"))]));
    const path = `${ROOT}/tasks/t1.json`;
    const theirs = { ...task("Theirs"), updatedAt: NOW + 5000 };
    rewrite(
      dav,
      path,
      JSON.stringify({ taskies: 1, kind: "tasks", updatedAt: NOW + 5000, data: theirs })
    );
    // An older local edit loses: the server's copy is stored and the entry cleared.
    const older = { ...task("Older"), updatedAt: NOW + 1000 };
    const lost: RunOutput = await adapter.run(input(first.state, [change("tasks", "t1", older)]));
    expect(lost.remote.tasks?.put?.map((row) => row.title)).toEqual(["Theirs"]);
    expect(lost.done).toEqual([syncKey("w1", "tasks", "t1")]);
    // A newer local edit wins and replaces the file.
    const newer = { ...task("Newest"), updatedAt: NOW + 9000 };
    const won = await adapter.run(input(lost.state, [change("tasks", "t1", newer)]));
    expect(won.remote.tasks?.put).toBeUndefined();
    const file = JSON.parse(new TextDecoder().decode(dav.files.get(path)?.body));
    expect(file.data.title).toBe("Newest");
  });

  test("records the apps would refuse are skipped with a warning", async () => {
    const dav = setup();
    const adapter = new WebdavAdapter(dav.fetcher);
    await connect(URL, "sam", "secret", dav.fetcher);
    const bad = { ...task("x"), title: "" };
    rewrite(
      dav,
      `${ROOT}/tasks/t1.json`,
      JSON.stringify({ taskies: 1, kind: "tasks", updatedAt: NOW, data: bad })
    );
    const output = await adapter.run(input({ ready: true, items: {} }, []));
    expect(output.remote.tasks).toBeUndefined();
    expect(output.warnings.join(" ")).toContain("title");
  });

  test("a missing parent folder and a wrong password say so", async () => {
    const dav = memoryDav();
    await expect(connect(URL, "sam", "secret", dav.fetcher)).rejects.toThrow("does not exist");
    await expect(connect(URL, "sam", "wrong", setup().fetcher)).rejects.toThrow(
      "refused the user name"
    );
  });

  test("attachment files go to files/ and come back", async () => {
    const dav = setup();
    const adapter = new WebdavAdapter(dav.fetcher);
    await connect(URL, "sam", "secret", dav.fetcher);
    const bytes = new TextEncoder().encode("hello").buffer;
    const attachment = { id: "a1" } as Parameters<
      NonNullable<typeof adapter.files>["upload"]
    >[0]["attachment"];
    const files = adapter.files;
    expect(await files.upload({ account: account(), secret: "secret", attachment, bytes })).toBe(
      true
    );
    expect(dav.files.has(`${ROOT}/files/a1`)).toBe(true);
    const back = await files.download({ account: account(), secret: "secret", id: "a1" });
    expect(new TextDecoder().decode(back)).toBe("hello");
  });
});
