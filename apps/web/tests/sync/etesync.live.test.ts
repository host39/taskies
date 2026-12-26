// Opt-in tests of the EteSync adapter against a real Etebase server (`docs/sync.md`, "EteSync").
// They run only when ETESYNC_TEST_URL is set (`make test-etesync`; CI runs the
// `etesync/test-server` image). Each test signs up a user of its own, so a server can be reused.

import { beforeAll, describe, expect, rstest, test } from "@rstest/core";
import {
  type Account,
  createInbox,
  createProject,
  createTask,
  type Project,
  type Task,
} from "@taskies/wasm";
import { mainKey, newSalt, readLogin, signupBody } from "@taskies/wasm/etesync";
import { loadTestCaldav, loadTestDomain, loadTestEtesync } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { emptySnapshot, type Kind, type Snapshot, syncKey } from "@web/store/types";
import {
  CaldavAdapter,
  calendarProjects,
  discover,
  readState as readCaldavState,
  startState,
} from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import { connect, EtesyncAdapter, readState } from "@web/sync/etesync";
import type { Fetch, Outgoing, RunOutput } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const URL_ = (process.env.ETESYNC_TEST_URL ?? "").replace(/\/+$/, "");
const live = Boolean(URL_);
const caldav = [
  process.env.CALDAV_TEST_URL ?? "",
  process.env.CALDAV_TEST_USER ?? "",
  process.env.CALDAV_TEST_PASSWORD ?? "",
] as const;
const PASSWORD = "a long test password";

// Every sign-in stretches the password with 256 MiB of Argon2id.
rstest.setConfig({ testTimeout: 30_000 });

let clock = Date.UTC(2026, 11, 13, 9, 0);
const tick = () => {
  clock += 60_000;
  return clock;
};

/** Signs up a new user the way EteSync's own apps do. */
async function signup(): Promise<{ username: string; secret: string }> {
  const username = `taskies${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const salt = newSalt();
  const key = mainKey(salt, PASSWORD);
  const response = await fetch(`${URL_}/api/v1/authentication/signup/`, {
    method: "POST",
    headers: { "content-type": "application/msgpack", accept: "application/msgpack" },
    body: signupBody(key, username, `${username}@example.com`, salt) as BodyInit,
  });
  expect(response.ok).toBe(true);
  const { token, accountKey } = readLogin(key, new Uint8Array(await response.arrayBuffer()));
  return { username, secret: JSON.stringify({ token, accountKey, mainKey: key }) };
}

/** One device: an adapter, its account state and secret, and its records. */
class Device {
  state: unknown = null;
  readonly adapter: EtesyncAdapter;
  snapshot: Snapshot = { ...emptySnapshot(), projects: [createInbox("inbox", 1)] };

  constructor(
    readonly username: string,
    public secret: string,
    fetcher?: Fetch
  ) {
    this.adapter = new EtesyncAdapter(fetcher);
  }

  account(): Account {
    return {
      id: "live",
      kind: "etesync",
      name: "Live",
      url: URL_,
      username: this.username,
      state: this.state,
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    };
  }

  async sync(changes: [Kind, string, unknown][] = []): Promise<RunOutput> {
    const outgoing: Outgoing[] = changes.map(([kind, id, data]) => ({
      entry: {
        id: syncKey("live", kind, id),
        account: "live",
        kind,
        record: id,
        version: 1,
        at: 1,
      },
      data: data as Outgoing["data"],
    }));
    for (const [kind, id, data] of changes) this.store(kind, id, data);
    const output = await this.adapter.run({
      account: this.account(),
      secret: this.secret,
      changes: outgoing,
      meta: new Map(),
      snapshot: this.snapshot,
      now: tick(),
    });
    this.state = output.state;
    if (output.secret) this.secret = output.secret;
    for (const [kind, rows] of Object.entries(output.remote)) {
      for (const id of rows?.delete ?? []) this.store(kind as Kind, id, null);
      for (const row of (rows?.put ?? []) as { id: string }[]) {
        const stored = kind === "projects" ? { ...row, account: "live" } : row;
        this.store(kind as Kind, row.id, stored);
      }
    }
    expect(output.warnings).toEqual([]);
    expect(output.done.length).toBe(outgoing.length);
    return output;
  }

  private store(kind: Kind, id: string, data: unknown): void {
    const table = (this.snapshot[kind] as { id: string }[]).filter((row) => row.id !== id);
    (this.snapshot[kind] as unknown[]) = data ? [...table, data] : table;
  }

  project(name: string): Project | undefined {
    return this.snapshot.projects.find((row) => row.name === name);
  }
}

const project = (name: string): Project => ({
  ...createProject({ name, order: 1 }, crypto.randomUUID(), tick()),
  account: "live",
});

const task = (projectId: string, id: string, title: string): Task =>
  createTask({ projectId, title, notes: "", due: null, order: 1 }, id, tick());

(live ? describe : describe.skip)("EteSync against a real server", () => {
  beforeAll(async () => {
    await loadTestDomain();
    await loadTestCaldav();
    await loadTestEtesync();
  });

  test("signs in with the password and opens the same account key", async () => {
    const { username } = await signup();
    const first = await connect(URL_, username, PASSWORD);
    const second = await connect(URL_, username, PASSWORD);
    expect(second.accountKey).toBe(first.accountKey);
    expect(second.token).not.toBe("");
    await expect(connect(URL_, username, "a wrong password")).rejects.toThrow();
  });

  test.skipIf(!caldav.every(Boolean))(
    "keeps EteSync moving while a CalDAV edit survives a restart and reconnect",
    async () => {
      const [url, caldavUser, caldavPassword] = caldav;
      const { home } = await discover(...caldav);
      const caldavInput = {
        kind: "caldav",
        name: "Calendar",
        url,
        username: caldavUser,
        order: 0,
      } as const;
      const { username, secret } = await signup();
      let blocked = false;
      const calendarFetch: Fetch = (href, init) =>
        blocked
          ? Promise.reject(new TypeError("Calendar unavailable to this device"))
          : fetch(href, init);

      const store = new MemoryStore();
      const open = async () => {
        const workspace = await Workspace.open(store);
        const engine = await Sync.open(workspace, store, {
          caldav: new CaldavAdapter(calendarFetch),
          etesync: new EtesyncAdapter(),
        });
        return { workspace, engine };
      };
      const writer = await open();
      const calendarAccount = await writer.engine.addAccount(
        caldavInput,
        caldavPassword,
        startState([], home)
      );
      const eteAccount = await writer.engine.addAccount(
        { kind: "etesync", name: "Encrypted Lists", url: URL_, username, order: 1 },
        secret
      );
      const calendar = await writer.workspace.addProject({
        name: `Mixed Calendar ${crypto.randomUUID()}`,
        account: calendarAccount.id,
      });
      const collection = await writer.workspace.addProject({
        name: "Encrypted Project",
        account: eteAccount.id,
      });
      const fields = { title: "Confirm Meeting", notes: "Original directions" };
      const meeting = await writer.workspace.addTask({ projectId: calendar.id, ...fields });
      await writer.engine.runAll(true);
      const href = readCaldavState(writer.engine.account(calendarAccount.id)?.state).calendars.find(
        (item) => item.projectId === calendar.id
      )?.state.href;
      if (!href) throw new Error("The writer did not create the CalDAV calendar.");

      try {
        expect(writer.engine.getState().status[calendarAccount.id]?.status).toBe("synced");
        blocked = true;
        const edited = { ...fields, notes: "Use the east entrance after the restart" };
        await writer.workspace.updateTask(meeting.id, { notes: edited.notes });
        const healthy = { title: "Send Notes", notes: "EteSync can still write during the outage" };
        await writer.workspace.addTask({ projectId: collection.id, ...healthy });
        await writer.engine.runAll(true);
        expect(writer.engine.getState().status[calendarAccount.id]?.status).not.toBe("synced");
        expect(writer.engine.pending(calendarAccount.id)).toBe(1);
        expect(writer.engine.getState().status[eteAccount.id]?.status).toBe("synced");
        expect(writer.engine.pending(eteAccount.id)).toBe(0);

        const eteReader = new Device(username, secret);
        await eteReader.sync();
        expect(eteReader.snapshot.tasks).toMatchObject([healthy]);
        expect(eteReader.project(calendar.name)).toBeUndefined();

        const resumed = await open();
        await resumed.engine.runAll(true);
        expect(resumed.workspace.task(meeting.id)).toMatchObject(edited);
        expect(resumed.engine.pending(calendarAccount.id)).toBe(1);
        expect(resumed.engine.pending(eteAccount.id)).toBe(0);
        blocked = false;
        await resumed.engine.runAll(true);
        expect(resumed.engine.getState().status[calendarAccount.id]?.status).toBe("synced");
        expect(resumed.engine.pending(calendarAccount.id)).toBe(0);
        expect(resumed.workspace.snapshot().tasks).toHaveLength(2);

        const { calendars } = await discover(...caldav);
        expect(calendars.some((item) => item.name === collection.name)).toBe(false);
        const [picked] = calendarProjects(
          calendars.filter((item) => item.href === href),
          [],
          Date.now(),
          () => crypto.randomUUID()
        );
        if (!picked) throw new Error("The CalDAV calendar was not found after reconnecting.");
        const readerStore = new MemoryStore();
        const readerWorkspace = await Workspace.open(readerStore);
        const reader = await Sync.open(readerWorkspace, readerStore, {
          caldav: new CaldavAdapter(),
        });
        const connected = await reader.addAccount(
          caldavInput,
          caldavPassword,
          startState([{ calendar: picked.calendar, projectId: picked.project.id }], home),
          { projects: { put: [picked.project] } }
        );
        expect(reader.getState().status[connected.id]?.status).toBe("synced");
        expect(readerWorkspace.snapshot().tasks).toMatchObject([
          { ...edited, projectId: picked.project.id },
        ]);
      } finally {
        await fetch(new URL(href, url), {
          method: "DELETE",
          headers: { authorization: `Basic ${btoa(`${caldavUser}:${caldavPassword}`)}` },
        });
      }
    },
    60_000
  );

  test("two devices share task lists and tasks", async () => {
    const { username } = await signup();
    const one = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const two = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const garden = project("Garden");
    await one.sync([
      ["projects", garden.id, garden],
      ["tasks", "t1", task(garden.id, "t1", "Prune roses")],
    ]);
    expect(readState(one.state).lists.map((list) => list.name)).toEqual(["Garden"]);

    await two.sync();
    const there = two.project("Garden");
    expect(there).toBeDefined();
    expect(two.snapshot.tasks.map((row) => [row.title, row.projectId])).toEqual([
      ["Prune roses", there?.id],
    ]);

    const edited = { ...two.snapshot.tasks[0], title: "Prune all roses", updatedAt: tick() };
    await two.sync([["tasks", "t1", edited]]);
    await one.sync();
    expect(one.snapshot.tasks.map((row) => row.title)).toEqual(["Prune all roses"]);

    await one.sync([["tasks", "t1", null]]);
    await two.sync();
    expect(two.snapshot.tasks).toEqual([]);
  });

  test("preserves task details through reauthentication, edits and a fresh device pull", async () => {
    const { username } = await signup();
    const session = await connect(URL_, username, PASSWORD);
    const first = new Device(username, JSON.stringify({ ...session, token: "expired" }));
    const plans = project("Travel plans");
    const parent: Task = {
      ...task(plans.id, "travel-1", "Plan the trip"),
      notes: "Check train times.\nReserve a room near the station.",
      priority: 1,
      due: { date: "2026-12-22", time: "10:15:00" },
      recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
    };
    const child = { ...task(plans.id, "travel-2", "Look up the connection"), parentId: parent.id };
    await first.sync([
      ["projects", plans.id, plans],
      ["tasks", parent.id, parent],
      ["tasks", child.id, child],
    ]);
    const second = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    await second.sync();
    const edit = second.snapshot.tasks.find(({ id }) => id === parent.id);
    if (!edit) throw new Error("Task missing on the second device");
    await second.sync([
      ["tasks", edit.id, { ...edit, title: "Plan the winter trip", updatedAt: tick() }],
    ]);

    const fresh = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    await fresh.sync();
    expect(fresh.snapshot.tasks.map(({ id }) => id).sort()).toEqual([parent.id, child.id]);
    expect(fresh.snapshot.tasks.find(({ id }) => id === parent.id)).toMatchObject({
      title: "Plan the winter trip",
      notes: parent.notes,
      priority: parent.priority,
      due: parent.due,
      recurrence: parent.recurrence,
    });
    expect(fresh.snapshot.tasks.find(({ id }) => id === child.id)).toMatchObject({
      parentId: parent.id,
    });
  });

  test("renaming a project renames its list on the other device", async () => {
    const { username } = await signup();
    const one = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const two = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const errands = project("Errands");
    await one.sync([["projects", errands.id, errands]]);
    await two.sync();
    expect(two.project("Errands")).toBeDefined();
    const renamed = { ...errands, name: "Shopping", updatedAt: tick() };
    await one.sync([["projects", errands.id, renamed]]);
    await two.sync();
    expect(two.project("Shopping")).toBeDefined();
    expect(two.project("Errands")).toBeUndefined();
  });

  test("the later edit wins when both devices change a task", async () => {
    const { username } = await signup();
    const one = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const two = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const garden = project("Garden");
    await one.sync([
      ["projects", garden.id, garden],
      ["tasks", "t1", task(garden.id, "t1", "Mow")],
    ]);
    await two.sync();
    const late = { ...two.snapshot.tasks[0], title: "Mow late", updatedAt: tick() };
    await two.sync([["tasks", "t1", late]]);
    // One's edit is older: the upload meets the newer revision and takes it instead.
    const early = { ...one.snapshot.tasks[0], title: "Mow early", updatedAt: late.updatedAt - 1 };
    one.snapshot.tasks = [one.snapshot.tasks[0]];
    const output = await one.sync([["tasks", "t1", early]]);
    expect(output.remote.tasks?.put?.map((row) => row.title)).toEqual(["Mow late"]);
    await two.sync();
    expect(two.snapshot.tasks.map((row) => row.title)).toEqual(["Mow late"]);
  });

  test("a delete and an edit at the same time keep the edit", async () => {
    const { username } = await signup();
    const one = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const two = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const garden = project("Garden");
    const titles = ["Edited after the delete", "Deleted after the edit"];
    await one.sync([
      ["projects", garden.id, garden],
      ["tasks", "t1", task(garden.id, "t1", "Mow")],
      ["tasks", "t2", task(garden.id, "t2", "Rake")],
    ]);
    await two.sync();
    const [mow, rake] = ["t1", "t2"].map((id) =>
      two.snapshot.tasks.find((row) => row.id === id)
    ) as [Task, Task];

    await one.sync([["tasks", "t1", null]]);
    await two.sync([["tasks", "t1", { ...mow, title: titles[0], updatedAt: tick() }]]);
    await two.sync([["tasks", "t2", { ...rake, title: titles[1], updatedAt: tick() }]]);
    await one.sync([["tasks", "t2", null]]);
    for (const device of [two, one]) {
      await device.sync();
      expect(device.snapshot.tasks.map((row) => row.title).sort()).toEqual([...titles].sort());
    }
  });

  test("undoing a synced delete brings the task back on every device", async () => {
    const { username } = await signup();
    const one = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    const garden = project("Garden");
    const mow: Task = { ...task(garden.id, "t1", "Mow"), notes: "Edges too", priority: 2 };
    await one.sync([
      ["projects", garden.id, garden],
      ["tasks", "t1", mow],
    ]);
    await one.sync([["tasks", "t1", null]]);
    await one.sync([["tasks", "t1", mow]]);
    const two = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    await two.sync();
    expect(two.snapshot.tasks).toHaveLength(1);
    expect(two.snapshot.tasks[0]).toMatchObject({ title: "Mow", notes: "Edges too", priority: 2 });
  });

  test("an upload whose answer was lost is retried without a duplicate", async () => {
    const { username } = await signup();
    const secret = JSON.stringify(await connect(URL_, username, PASSWORD));
    let lose = false;
    const one = new Device(username, secret, async (input, init) => {
      const response = await fetch(input, init);
      if (!lose || !String(input).includes("/item/transaction/")) return response;
      lose = false;
      throw new TypeError("Failed to fetch");
    });
    const garden = project("Garden");
    await one.sync([["projects", garden.id, garden]]);
    const mow = task(garden.id, "t1", "Mow");
    lose = true;
    await expect(one.sync([["tasks", "t1", mow]])).rejects.toThrow();
    // The outbox still holds the task: the next run, after a restart, sends it again.
    one.state = JSON.parse(JSON.stringify(one.state));
    await one.sync([["tasks", "t1", mow]]);
    const two = new Device(username, JSON.stringify(await connect(URL_, username, PASSWORD)));
    await two.sync();
    expect(two.snapshot.tasks.map((row) => [row.id, row.title])).toEqual([["t1", "Mow"]]);
  });

  test("an expired session signs in again with the stored main key", async () => {
    const { username } = await signup();
    const session = await connect(URL_, username, PASSWORD);
    const one = new Device(username, JSON.stringify({ ...session, token: "expired" }));
    const output = await one.sync();
    expect(output.secret).toBeDefined();
    expect(JSON.parse(output.secret ?? "{}").accountKey).toBe(session.accountKey);
  });
});
