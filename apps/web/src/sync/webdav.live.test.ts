// Opt-in tests of the WebDAV adapter against a real server (`docs/sync.md`, "WebDAV"). They run
// only when WEBDAV_TEST_URL, WEBDAV_TEST_USER and WEBDAV_TEST_PASSWORD are set (`make
// test-webdav`; `scripts/webdav-server.sh` starts WsgiDAV). Each test syncs two devices through a
// folder of its own under the URL and deletes it afterwards, so a server can be reused.

import { afterAll, beforeAll, describe, expect, test } from "@rstest/core";
import {
  type Account,
  type Attachment,
  createInbox,
  createLabel,
  createProject,
  createTask,
  type Project,
  type Task,
} from "@taskies/wasm";
import { joinHref } from "@taskies/wasm/webdav";
import { emptySnapshot, type Kind, type Snapshot, syncKey } from "@web/store/types";
import type { Outgoing, RunOutput } from "@web/sync/types";
import { connect, WebdavAdapter } from "@web/sync/webdav";
import { loadTestDomain, loadTestWebdav } from "@web/testing/domain";

const URL_ = process.env.WEBDAV_TEST_URL ?? "";
const USER = process.env.WEBDAV_TEST_USER ?? "";
const PASSWORD = process.env.WEBDAV_TEST_PASSWORD ?? "";
const live = Boolean(URL_ && USER && PASSWORD);
const AUTH = `Basic ${btoa(`${USER}:${PASSWORD}`)}`;

let clock = Date.UTC(2026, 11, 13, 9, 0);
const tick = () => {
  clock += 60_000;
  return clock;
};

const made: string[] = [];

/** A folder of its own for one test, made with its parents. */
async function folder(): Promise<string> {
  const url = `${URL_.replace(/\/$/, "")}/${crypto.randomUUID()}`;
  await fetch(URL_, { method: "MKCOL", headers: { authorization: AUTH } });
  made.push(url);
  return url;
}

/** One device: an adapter, its account state, and its records. */
class Device {
  state: unknown = null;
  readonly adapter = new WebdavAdapter();
  snapshot: Snapshot = { ...emptySnapshot(), projects: [createInbox("inbox", 1)] };

  constructor(readonly url: string) {}

  account(): Account {
    return {
      id: "live",
      kind: "webdav",
      name: "Live",
      url: this.url,
      username: USER,
      state: this.state,
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    };
  }

  async sync(changes: [Kind, string, unknown][] = []): Promise<RunOutput> {
    const outgoing: Outgoing[] = changes.map(([kind, id, data]) => ({
      entry: { id: syncKey("live", kind, id), account: "live", kind, record: id, version: 1 },
      data: data as Outgoing["data"],
    }));
    const output = await this.adapter.run({
      account: this.account(),
      secret: PASSWORD,
      changes: outgoing,
      meta: new Map(),
      snapshot: this.snapshot,
      now: tick(),
    });
    this.state = output.state;
    for (const [kind, rows] of Object.entries(output.remote)) {
      const table = this.snapshot[kind as Kind] as { id: string }[];
      const put = (rows?.put ?? []) as { id: string }[];
      const gone = new Set([...(rows?.delete ?? []), ...put.map((row) => row.id)]);
      (this.snapshot[kind as Kind] as { id: string }[]) = [
        ...table.filter((row) => !gone.has(row.id)),
        ...put,
      ];
    }
    expect(output.done.length).toBe(outgoing.length);
    return output;
  }
}

const project = (): Project => ({
  ...createProject({ name: "Garden", order: 1 }, "garden", tick()),
  account: "live",
});

const task = (id: string, title: string): Task =>
  createTask({ projectId: "garden", title, notes: "", due: null, order: 1 }, id, tick());

(live ? describe : describe.skip)("WebDAV against a real server", () => {
  beforeAll(async () => {
    await loadTestDomain();
    await loadTestWebdav();
  });

  afterAll(async () => {
    for (const url of made) {
      await fetch(`${url}/`, { method: "DELETE", headers: { authorization: AUTH } });
    }
  });

  test("two devices share projects, tasks and labels", async () => {
    const url = await folder();
    await connect(url, USER, PASSWORD);
    const one = new Device(url);
    const two = new Device(url);
    const label = createLabel({ name: "outside", color: "green", order: 0 }, "l1", tick());
    await one.sync([
      ["projects", "garden", project()],
      ["tasks", "t1", task("t1", "Prune roses")],
      ["labels", "l1", label],
    ]);
    await two.sync();
    expect(two.snapshot.tasks.map((row) => row.title)).toEqual(["Prune roses"]);
    expect(two.snapshot.labels.map((row) => row.name)).toEqual(["outside"]);
    const edited = { ...two.snapshot.tasks[0], title: "Prune all roses", updatedAt: tick() };
    await two.sync([["tasks", "t1", edited]]);
    await one.sync();
    expect(one.snapshot.tasks.map((row) => row.title)).toEqual(["Prune all roses"]);
    await one.sync([["tasks", "t1", null]]);
    await two.sync();
    expect(two.snapshot.tasks).toEqual([]);
  });

  test("the later edit wins when both devices change a task", async () => {
    const url = await folder();
    const one = new Device(url);
    const two = new Device(url);
    await one.sync([
      ["projects", "garden", project()],
      ["tasks", "t1", task("t1", "Mow")],
    ]);
    await two.sync();
    const early = { ...one.snapshot.tasks[0], title: "Mow early" };
    one.snapshot.tasks = [{ ...task("t1", "Mow early"), updatedAt: tick() }];
    const late = { ...task("t1", "Mow late"), updatedAt: tick() };
    await two.sync([["tasks", "t1", late]]);
    // One's edit is older: the push meets the newer file and stores it instead.
    const output = await one.sync([["tasks", "t1", { ...early, updatedAt: late.updatedAt - 1 }]]);
    expect(output.remote.tasks?.put?.map((row) => row.title)).toEqual(["Mow late"]);
    const file = await fetch(joinHref(url, `${new URL(url).pathname}/tasks/t1.json`), {
      headers: { authorization: AUTH },
    });
    expect((await file.json()).data.title).toBe("Mow late");
  });

  test("attachment files go up and come down", async () => {
    const url = await folder();
    const one = new Device(url);
    await one.sync();
    const bytes = new TextEncoder().encode("seed list").buffer;
    const attachment = { id: "a1" } as Attachment;
    const files = one.adapter.files;
    expect(
      await files.upload({ account: one.account(), secret: PASSWORD, attachment, bytes })
    ).toBe(true);
    const back = await files.download({ account: one.account(), secret: PASSWORD, id: "a1" });
    expect(new TextDecoder().decode(back)).toBe("seed list");
  });
});
