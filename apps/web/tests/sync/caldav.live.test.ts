// Opt-in tests of the CalDAV adapter against a real server (`docs/sync.md`, "Testing Against a
// Server"). They run only when CALDAV_TEST_URL, CALDAV_TEST_USER and CALDAV_TEST_PASSWORD are
// set (`make test-caldav`). Each test makes its own calendar with MKCALENDAR and removes it
// afterwards, so a server can be reused.

import { afterAll, beforeAll, describe, expect, test } from "@rstest/core";
import {
  type Account,
  completeTree,
  createInbox,
  createLabel,
  createProject,
  createTask,
  type Label,
  type Project,
  placeTask,
  type Task,
  updateTask,
} from "@taskies/wasm";
import { joinHref } from "@taskies/wasm/caldav";
import { loadTestCaldav, loadTestDomain } from "@test/domain";
import { calendarDelivery } from "@web/reminders/calendar";
import { MemoryStore } from "@web/store/memory";
import { emptySnapshot, syncKey } from "@web/store/types";
import {
  CaldavAdapter,
  type CaldavState,
  calendarProjects,
  discover,
  readState,
  startState,
} from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import type { Fetch, RunOutput } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const URL_ = process.env.CALDAV_TEST_URL ?? "";
const USER = process.env.CALDAV_TEST_USER ?? "";
const PASSWORD = process.env.CALDAV_TEST_PASSWORD ?? "";
const live = Boolean(URL_ && USER && PASSWORD);
const ROUND_TRIP_TIMEOUT = 30_000;

// The local Radicale fixture provisions a second home. Single-user servers run the other tests.
const other = [
  process.env.CALDAV_TEST_OTHER_URL ?? "",
  process.env.CALDAV_TEST_OTHER_USER ?? "",
  process.env.CALDAV_TEST_OTHER_PASSWORD ?? "",
] as const;

const AUTH = `Basic ${btoa(`${USER}:${PASSWORD}`)}`;
const ACCOUNT = "live";
let calendarHome: string;
const real: Fetch = (input, init) => fetch(input, init);

let clock = Date.UTC(2026, 11, 4, 9, 0);
const tick = () => {
  clock += 60_000;
  return clock;
};

/** A request the test makes itself, as another client would. */
async function dav(
  method: string,
  href: string,
  body?: string,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(joinHref(URL_, href), {
    method,
    headers: { authorization: AUTH, ...headers },
    body,
  });
}

function vtodo(uid: string, lines: string[]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Other Client//EN",
    "BEGIN:VTODO",
    `UID:${uid}`,
    "DTSTAMP:20261201T100000Z",
    ...lines,
    "END:VTODO",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

type Resource = { href: string; uid: string };

/** One test's calendar and the devices syncing it. */
class Place {
  readonly project: Project;
  home = "";
  href = "";
  devices: Device[] = [];
  private readonly resources = new Map<string, Resource>();

  constructor(name: string) {
    const id = `davtest-${name}-${Math.random().toString(36).slice(2, 8)}`;
    this.project = {
      ...createProject({ name: `Live ${name}`, order: 1 }, id, 1),
      account: ACCOUNT,
    };
  }

  device(fetcher: Fetch = real): Device {
    const device = new Device(this.project, fetcher, this.resources);
    this.devices.push(device);
    return device;
  }

  /** Syncs the first device so the calendar exists, and returns its href. */
  async open(device: Device): Promise<Device> {
    await device.sync();
    const state = readState(device.state);
    this.home = state.home ?? "";
    this.href = state.calendars[0]?.state.href ?? "";
    expect(this.href).not.toBe("");
    return device;
  }

  resource(id: string): string {
    return this.resources.get(id)?.href ?? `${this.href}${id}.ics`;
  }

  uid(id: string): string {
    return this.resources.get(id)?.uid ?? id;
  }

  /** The text of a resource on the server, or null when it is gone. */
  async text(id: string): Promise<string | null> {
    const response = await dav("GET", this.resource(id));
    return response.ok ? (await response.text()).replace(/\r\n[ \t]/g, "") : null;
  }

  /** Writes a resource the way another client would, with `If-Match` when it exists. */
  async put(id: string, lines: string[]): Promise<void> {
    const uid = this.uid(id);
    const url = this.resource(id);
    const old = await dav("GET", url);
    const headers: Record<string, string> = { "content-type": "text/calendar; charset=utf-8" };
    if (old.ok) {
      const etag = old.headers.get("etag");
      if (etag) headers["if-match"] = etag;
    } else {
      headers["if-none-match"] = "*";
    }
    await old.text();
    const response = await dav("PUT", url, vtodo(uid, lines), headers);
    expect(response.status, `PUT ${url}`).toBeLessThan(300);
  }

  async remove(): Promise<void> {
    if (this.href) await dav("DELETE", this.href);
  }
}

/** The device's side: its tasks, its sync state and its outbox. */
class Device {
  tasks: Task[] = [];
  labels: Label[] = [];
  state: unknown = startState([], calendarHome);
  outbox = new Map<string, Task | null>();
  warnings: string[] = [];
  last: RunOutput | undefined;

  constructor(
    public project: Project,
    private readonly fetcher: Fetch,
    private readonly resources: Map<string, Resource>
  ) {}

  /** A local change: store the task and queue its upload. */
  save(task: Task): Task {
    this.tasks = [...this.tasks.filter((row) => row.id !== task.id), task];
    this.outbox.set(task.id, task);
    return task;
  }

  /** A local deletion. */
  remove(id: string): void {
    const localId = this.find(id)?.id ?? id;
    this.tasks = this.tasks.filter((row) => row.id !== localId);
    this.outbox.set(localId, null);
  }

  find(id: string): Task | undefined {
    const uid = this.resources.get(id)?.uid ?? id;
    const binding = readState(this.state).calendars[0]?.identities?.bindings.find(
      (entry) => entry.uid === uid
    );
    return this.tasks.find((task) => task.id === (binding?.id ?? id));
  }

  async sync(warnings: string[] = []): Promise<RunOutput> {
    const adapter = new CaldavAdapter(this.fetcher);
    for (let attempt = 0; attempt < 6; attempt++) {
      const output = await this.syncOnce(adapter);
      if (output.followUp) continue;
      expect(output.warnings).toEqual(warnings);
      return output;
    }
    throw new Error("CalDAV did not settle the fixture state.");
  }

  private async syncOnce(adapter: CaldavAdapter): Promise<RunOutput> {
    const account: Account = {
      id: ACCOUNT,
      kind: "caldav",
      name: "Live",
      url: URL_,
      username: USER,
      state: this.state,
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const captured = new Map(this.outbox);
    const changes = [...captured].map(([record, data]) => ({
      entry: {
        id: syncKey(ACCOUNT, "tasks", record),
        account: ACCOUNT,
        kind: "tasks" as const,
        record,
        version: 1,
        at: 1,
      },
      data: data as never,
    }));
    const output = await adapter.run(
      {
        account,
        secret: PASSWORD,
        changes,
        meta: new Map(),
        snapshot: {
          ...emptySnapshot(),
          projects: [createInbox("inbox", 1), this.project],
          tasks: this.tasks,
          labels: this.labels,
        },
        now: tick(),
      },
      ({ record }) => captured.has(record) && this.outbox.get(record) === captured.get(record)
    );
    this.state = output.state;
    const state = readState(output.state);
    for (const { id, uid } of state.reserved?.entries ?? []) {
      const href = state.calendars[0]?.state.href;
      if (href && !this.resources.has(id))
        this.resources.set(id, { uid, href: `${href}${uid}.ics` });
    }
    for (const binding of state.calendars[0]?.identities?.bindings ?? []) {
      this.resources.set(binding.id, { uid: binding.uid, href: binding.href });
    }
    for (const id of output.remote.tasks?.delete ?? []) {
      this.tasks = this.tasks.filter((task) => task.id !== id);
    }
    for (const row of output.remote.tasks?.put ?? []) {
      this.tasks = [...this.tasks.filter((task) => task.id !== row.id), row as Task];
    }
    for (const row of output.remote.labels?.put ?? []) {
      this.labels = [...this.labels.filter((label) => label.id !== row.id), row as Label];
    }
    for (const id of output.done) {
      const prefix = syncKey(ACCOUNT, "tasks", "");
      const record = id.slice(prefix.length);
      if (id.startsWith(prefix) && this.outbox.get(record) === captured.get(record))
        this.outbox.delete(record);
    }
    this.warnings = output.warnings;
    this.last = output;
    return output;
  }

  calendar() {
    return readState(this.state).calendars[0]?.state;
  }
}

const places: Place[] = [];
function place(name: string): Place {
  const made = new Place(name);
  places.push(made);
  return made;
}

/** Hides `sync-token` from PROPFIND answers, so the adapter takes the ctag and ETag path. */
const withoutTokens: Fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (init?.method !== "PROPFIND") return response;
  const text = (await response.text()).replace(
    /<(\w+:)?sync-token>[^<]*<\/(\w+:)?sync-token>/g,
    ""
  );
  return new Response(text, { status: response.status, headers: response.headers });
};

function newTask(project: string, id: string, title: string, extra: Partial<Task> = {}): Task {
  return {
    ...createTask({ projectId: project, title, notes: "", due: null, order: 1 }, id, tick()),
    ...extra,
  };
}

(live ? describe : describe.skip)("CalDAV against a real server", () => {
  beforeAll(async () => {
    await loadTestDomain();
    await loadTestCaldav();
    calendarHome = (await discover(URL_, USER, PASSWORD)).home;
  });

  afterAll(async () => {
    for (const made of places) await made.remove();
  });

  test(
    "a dragged position between adjacent tasks syncs to another device",
    async () => {
      const calendar = place("task-order");
      const editor = await calendar.open(calendar.device());
      const observer = calendar.device();
      for (const [order, id] of ["first", "last", "moved"].entries()) {
        editor.save(newTask(calendar.project.id, id, id, { order }));
      }
      await editor.sync();
      const found = (await discover(URL_, USER, PASSWORD)).calendars.find(
        ({ href }) => href === calendar.href
      );
      if (!found) throw new Error("Missing calendar on observer device");
      observer.state = startState(
        [{ calendar: found, projectId: calendar.project.id }],
        calendar.home
      );
      await observer.sync();
      expect(observer.find("moved")?.order).toBe(2);

      for (const task of placeTask(
        editor.tasks,
        "moved",
        { beside: "last", after: false },
        tick()
      )) {
        editor.save(task);
      }
      await editor.sync();
      await observer.sync();
      expect(observer.find("moved")?.order).toBe(0.5);
      expect(observer.tasks.sort((a, b) => a.order - b.order).map((task) => task.title)).toEqual([
        "first",
        "moved",
        "last",
      ]);
    },
    ROUND_TRIP_TIMEOUT
  );

  test(
    "moves a task to a second calendar and verifies it from a fresh reader",
    async () => {
      const { home } = await discover(URL_, USER, PASSWORD);
      const store = new MemoryStore();
      const workspace = await Workspace.open(store);
      const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter() });
      const account = await sync.addAccount(
        { kind: "caldav", name: USER, url: URL_, username: USER, order: 0 },
        PASSWORD,
        startState([], home)
      );
      const from = await workspace.addProject({ name: "Source", account: account.id });
      const to = await workspace.addProject({ name: "Target", account: account.id });
      const task = await workspace.addTask({
        projectId: from.id,
        title: "Move this task",
        notes: "Original notes",
      });
      const state = () => readState(sync.account(account.id)?.state);
      try {
        await sync.runAccount(account.id, true);
        expect(state().calendars).toHaveLength(2);
        const source = state().calendars.find(({ projectId }) => projectId === from.id);
        const [resource] = Object.entries(source?.state.items ?? {});
        if (!resource) throw new Error("Missing original DAV resource");
        const [href, { taskId: uid }] = resource;

        await workspace.moveTask(task.id, { projectId: to.id });
        await sync.runAccount(account.id, true);
        expect(sync.getState().status[account.id]?.message).toBeUndefined();
        expect((await store.loadDevice()).outbox).toEqual([]);
        expect(workspace.task(task.id)).toMatchObject({
          id: task.id,
          projectId: to.id,
          title: task.title,
          notes: task.notes,
        });
        expect((await dav("GET", href)).status).toBe(404);

        const fresh = new MemoryStore();
        const reader = await Workspace.open(fresh);
        const readerSync = await Sync.open(reader, fresh, { caldav: new CaldavAdapter() });
        const readingAccount = await readerSync.addAccount(
          { kind: "caldav", name: USER, url: URL_, username: USER, order: 0 },
          PASSWORD,
          {
            home,
            calendars: state().calendars.map(({ projectId, name, state }) => ({
              projectId,
              name,
              state: { href: state.href, items: {} },
            })),
          },
          { projects: { put: [from, to] } }
        );
        expect(readerSync.getState().status[readingAccount.id]?.message).toBeUndefined();
        expect(reader.snapshot().tasks).toMatchObject([
          { projectId: to.id, title: task.title, notes: task.notes },
        ]);
        const read = readState(readerSync.account(readingAccount.id)?.state).calendars;
        expect(read.find(({ projectId }) => projectId === from.id)?.state.items).toEqual({});
        const destination = read.find(({ projectId }) => projectId === to.id);
        expect(Object.values(destination?.state.items ?? {}).map(({ taskId }) => taskId)).toEqual([
          uid,
        ]);
      } finally {
        for (const calendar of state().calendars) await dav("DELETE", calendar.state.href);
      }
    },
    ROUND_TRIP_TIMEOUT
  );

  test(
    "moves a task whose first upload was refused without duplicating it",
    async () => {
      const { home } = await discover(URL_, USER, PASSWORD);
      const store = new MemoryStore();
      const workspace = await Workspace.open(store);
      let sourceHref: string | undefined;
      let refused = 0;
      const fetcher: Fetch = (url, init) => {
        if (init?.method === "PUT" && sourceHref && new URL(url).pathname.startsWith(sourceHref)) {
          refused++;
          return Promise.resolve(new Response(null, { status: 403 }));
        }
        return fetch(url, init);
      };
      const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
      const account = await sync.addAccount(
        { kind: "caldav", name: USER, url: URL_, username: USER, order: 0 },
        PASSWORD,
        startState([], home)
      );
      const from = await workspace.addProject({ name: "Refused Source", account: account.id });
      const to = await workspace.addProject({ name: "Refused Target", account: account.id });
      const state = () => readState(sync.account(account.id)?.state);
      try {
        await sync.runAccount(account.id, true);
        sourceHref = state().calendars.find(({ projectId }) => projectId === from.id)?.state.href;
        if (!sourceHref) throw new Error("Missing initial calendar");
        const task = await workspace.addTask({ projectId: from.id, title: "First upload" });
        await sync.runAccount(account.id, true);
        expect(refused).toBeGreaterThan(0);
        const uid = state().reserved?.entries.find(({ id }) => id === task.id)?.uid;
        expect(uid).toBeTruthy();
        expect((await store.loadDevice()).outbox).toContainEqual(
          expect.objectContaining({ kind: "tasks", record: task.id })
        );

        await workspace.moveTask(task.id, { projectId: to.id });
        await sync.runAccount(account.id, true);
        const reopened = await Workspace.open(store);
        const reader = await Sync.open(reopened, store, { caldav: new CaldavAdapter() });
        await reader.runAccount(account.id, true);
        expect((await store.loadDevice()).outbox).toEqual([]);
        expect(reopened.snapshot().tasks).toEqual([
          expect.objectContaining({ id: task.id, projectId: to.id, title: "First upload" }),
        ]);
        const target = readState(reader.account(account.id)?.state).calendars.find(
          ({ projectId }) => projectId === to.id
        );
        expect(Object.values(target?.state.items ?? {})).toEqual([
          expect.objectContaining({ taskId: uid }),
        ]);
      } finally {
        for (const calendar of state().calendars) await dav("DELETE", calendar.state.href);
      }
    },
    ROUND_TRIP_TIMEOUT
  );

  test("discovers the principal, the home set and the task calendars", async () => {
    const found = await discover(URL_, USER, PASSWORD);
    expect(found.home).toMatch(/^\//);
    expect(Array.isArray(found.calendars)).toBe(true);
    for (const calendar of found.calendars) expect(calendar.href.startsWith(found.home)).toBe(true);
  });

  for (const separateAccounts of [false, true])
    test.skipIf(separateAccounts && !other.every(Boolean))(
      `same UID in two ${separateAccounts ? "accounts" : "lists"} survives editing, deletion, Undo and a fresh reader`,
      async () => {
        const uid = crypto.randomUUID();
        const childUid = crypto.randomUUID();
        const store = new MemoryStore();
        const open = async (device: MemoryStore) => {
          const workspace = await Workspace.open(device);
          const sync = await Sync.open(workspace, device, { caldav: new CaldavAdapter() });
          return { workspace, sync };
        };
        const first = await open(store);
        const cleanup: (() => Promise<Response>)[] = [];
        async function connect(credentials: readonly [string, string, string]) {
          const [url, username, password] = credentials;
          const input = { kind: "caldav", name: username, url, username, order: 0 } as const;
          const { home } = await discover(...credentials);
          const account = await first.sync.addAccount(input, password, startState([], home));
          return { credentials, input, home, account };
        }
        async function seed(
          connection: Awaited<ReturnType<typeof connect>>,
          title: string,
          minutes: number
        ) {
          const [url, username, password] = connection.credentials;
          const { account } = connection;
          const project = await first.workspace.addProject({
            name: `UID test ${title} ${uid}`,
            account: account.id,
          });
          await first.sync.runAccount(account.id, true);
          const list = readState(first.sync.account(account.id)?.state).calendars.find(
            (c) => c.projectId === project.id
          );
          if (!list) throw new Error("Missing fixture list");
          const href = list.state.href;
          const request = (method: string, path = "", body?: string) =>
            fetch(joinHref(url, href + path), {
              method,
              headers: {
                authorization: `Basic ${btoa(`${username}:${password}`)}`,
                ...(body ? { "content-type": "text/calendar", "if-none-match": "*" } : {}),
              },
              body,
            });
          cleanup.push(() => request("DELETE"));
          const parent = vtodo(uid, [
            `SUMMARY:${title}`,
            "DUE:20270102T110000Z",
            "BEGIN:VALARM",
            "ACTION:DISPLAY",
            "DESCRIPTION:Reminder",
            `TRIGGER;RELATED=END:-PT${minutes}M`,
            "END:VALARM",
          ]);
          expect((await request("PUT", `${uid}.ics`, parent)).ok).toBe(true);
          expect(
            (
              await request(
                "PUT",
                `${childUid}.ics`,
                vtodo(childUid, [`SUMMARY:${title} child`, `RELATED-TO:${uid}`])
              )
            ).ok
          ).toBe(true);
          return {
            connection,
            href,
            project,
            read: () => request("GET", `${childUid}.ics`),
          };
        }
        try {
          const primary = await connect([URL_, USER, PASSWORD]);
          const secondary = separateAccounts ? await connect(other) : primary;
          const a = await seed(primary, "First", 10);
          const b = await seed(secondary, "Second", 25);
          expect(a.href).not.toBe(b.href);
          await first.sync.runAll(true);
          const { workspace, sync } = await open(store);
          const tasks = workspace.snapshot().tasks;
          expect(new Set(tasks.map((t) => t.id)).size).toBe(4);
          const delivered = calendarDelivery(
            tasks,
            workspace.snapshot().projects,
            sync.getState().accounts
          );
          expect(delivered.find((task) => task.title === "First")?.reminders).toEqual([
            { kind: "beforeDue", minutes: 10 },
          ]);
          expect(delivered.find((task) => task.title === "Second")?.reminders).toEqual([
            { kind: "beforeDue", minutes: 25 },
          ]);
          expect(tasks.flatMap((task) => task.reminders ?? [])).toEqual([]);
          const child = tasks.find((t) => t.title === "Second child");
          if (!child) throw new Error("Missing child");
          expect(tasks.find((t) => t.id === child.parentId)).toMatchObject({
            title: "Second",
            projectId: b.project.id,
          });
          await workspace.updateTask(child.id, { title: "Edited child" });
          await sync.runAll(true);
          const check = async () => {
            const body = await (await b.read()).text();
            expect(body).toContain("SUMMARY:Edited child");
            expect(body).toContain(`UID:${childUid}`);
            expect(body).toContain(`RELATED-TO:${uid}`);
            expect((await store.loadDevice()).outbox).toEqual([]);
          };
          await check();
          await workspace.deleteTask(child.id);
          await sync.runAll(true);
          expect((await b.read()).status).toBe(404);
          expect(await (await a.read()).text()).toContain("SUMMARY:First child");
          await workspace.undo();
          await sync.runAll(true);
          await check();
          expect(workspace.task(child.id)?.title).toBe("Edited child");
          const fresh = await open(new MemoryStore());
          for (const connection of new Set([primary, secondary])) {
            const hrefs = [a, b]
              .filter((side) => side.connection === connection)
              .map((side) => side.href);
            const { calendars } = await discover(...connection.credentials);
            const picked = calendarProjects(
              calendars.filter((calendar) => hrefs.includes(calendar.href)),
              [],
              Date.now(),
              () => crypto.randomUUID()
            );
            expect(picked).toHaveLength(hrefs.length);
            await fresh.sync.addAccount(
              connection.input,
              connection.credentials[2],
              startState(
                picked.map(({ calendar, project }) => ({ calendar, projectId: project.id })),
                connection.home
              ),
              { projects: { put: picked.map(({ project }) => project) } }
            );
          }
          const rows = fresh.workspace.snapshot().tasks;
          expect(rows.map((t) => t.title).sort()).toEqual([
            "Edited child",
            "First",
            "First child",
            "Second",
          ]);
          expect(rows.find((t) => t.title === "Edited child")?.parentId).toBe(
            rows.find((t) => t.title === "Second")?.id
          );
          if (!separateAccounts) {
            await workspace.moveTask(child.id, { projectId: a.project.id });
            await sync.runAll(true);
            expect(await (await a.read()).text()).toContain("SUMMARY:First child");
            expect(await (await b.read()).text()).toContain("SUMMARY:Edited child");
            expect((await store.loadDevice()).outbox).toContainEqual(
              expect.objectContaining({ kind: "tasks", record: child.id })
            );
            const empty = await workspace.addProject({
              name: `UID move ${uid}`,
              account: primary.account.id,
            });
            const calendar = () =>
              readState(sync.account(primary.account.id)?.state).calendars.find(
                ({ projectId }) => projectId === empty.id
              );
            await sync.runAll(true);
            const target = calendar();
            if (!target) throw new Error("Missing empty move destination");
            cleanup.push(() => dav("DELETE", target.state.href));
            await workspace.moveTask(child.id, { projectId: empty.id });
            await sync.runAll(true);
            expect(workspace.task(child.id)).toMatchObject({
              projectId: empty.id,
              title: "Edited child",
            });
            expect((await store.loadDevice()).outbox).toEqual([]);
            expect((await b.read()).status).toBe(404);
            expect(await (await a.read()).text()).toContain("SUMMARY:First child");
            const [moved] = Object.values(calendar()?.state.items ?? {});
            expect(moved?.taskId).toBe(childUid);
          }
        } finally {
          await Promise.all(cleanup.map((remove) => remove()));
        }
      },
      ROUND_TRIP_TIMEOUT
    );

  test.skipIf(!other.every(Boolean))(
    "keeps two accounts isolated when one is removed from the workspace",
    async () => {
      expect(other[1]).not.toBe(USER);
      expect(new URL(other[0]).origin).toBe(new URL(URL_).origin);
      const open = async (store = new MemoryStore()) => {
        const workspace = await Workspace.open(store);
        const engine = await Sync.open(workspace, store, { caldav: new CaldavAdapter() });
        return { workspace, engine };
      };
      const store = new MemoryStore();
      const { workspace, engine } = await open(store);
      const name = `Shared Calendar Name ${crypto.randomUUID()}`;
      const title = "Review Plan";
      const cleanup: (() => Promise<Response>)[] = [];

      const add = async (credentials: readonly [string, string, string], notes: string) => {
        const [url, username, password] = credentials;
        const input = { kind: "caldav", name: username, url, username, order: 0 } as const;
        const { home } = await discover(...credentials);
        const account = await engine.addAccount(input, password, startState([], home));
        const project = await workspace.addProject({ name, account: account.id });
        await engine.runAccount(account.id, true);
        const href = readState(engine.account(account.id)?.state).calendars.find(
          (calendar) => calendar.projectId === project.id
        )?.state.href;
        if (!href) throw new Error("The account did not create its CalDAV calendar.");
        cleanup.push(() =>
          fetch(joinHref(url, href), {
            method: "DELETE",
            headers: { authorization: `Basic ${btoa(`${username}:${password}`)}` },
          })
        );
        const task = await workspace.addTask({ projectId: project.id, title, notes });
        return { credentials, input, home, href, account, project, task };
      };

      const checkRemote = async (side: Awaited<ReturnType<typeof add>>, notes: string) => {
        const { calendars } = await discover(...side.credentials);
        const [calendar] = calendars.filter((calendar) => calendar.name === name);
        expect(calendars.filter((calendar) => calendar.name === name)).toHaveLength(1);
        expect(calendar?.href).toBe(side.href);
        if (!calendar) throw new Error("The account did not expose its CalDAV calendar.");
        const [picked] = calendarProjects([calendar], [], Date.now(), () => crypto.randomUUID());
        const reader = await open();
        const account = await reader.engine.addAccount(
          side.input,
          side.credentials[2],
          startState([{ calendar, projectId: picked.project.id }], side.home),
          { projects: { put: [picked.project] } }
        );
        expect(reader.engine.getState().status[account.id]?.status).toBe("synced");
        expect(reader.workspace.snapshot().tasks).toMatchObject([
          { projectId: picked.project.id, title, notes },
        ]);
      };

      try {
        const first = await add([URL_, USER, PASSWORD], "First account only");
        const second = await add(other, "Second account only");
        expect(first.home).not.toBe(second.home);
        await engine.runAll(true);
        expect(engine.getState().status[first.account.id]?.status).toBe("synced");
        expect(engine.getState().status[second.account.id]?.status).toBe("synced");
        expect(workspace.snapshot().tasks).toHaveLength(2);

        await engine.removeAccount(first.account.id, false);
        const resumed = await open(store);
        expect(resumed.engine.getState().accounts.map(({ id }) => id)).toEqual([second.account.id]);
        expect(resumed.workspace.snapshot().tasks).toMatchObject([
          { id: second.task.id, notes: second.task.notes, projectId: second.project.id },
        ]);

        const updated = "Second account still syncs after removing the first";
        await resumed.workspace.updateTask(second.task.id, { notes: updated });
        await resumed.engine.runAll(true);
        expect(resumed.engine.getState().status[second.account.id]?.status).toBe("synced");
        expect(resumed.engine.pending(second.account.id)).toBe(0);
        await Promise.all([checkRemote(first, first.task.notes), checkRemote(second, updated)]);
      } finally {
        await Promise.all(cleanup.map((remove) => remove()));
      }
    }
  );

  test(
    "makes a calendar from a project, pushes a task and pulls it on another device",
    async () => {
      const here = place("push");
      const first = await here.open(here.device());
      const task = first.save(
        newTask(here.project.id, "push-1", "Buy stamps", { notes: "Books of ten" })
      );
      await first.sync();
      expect(first.outbox.size).toBe(0);

      const found = await discover(URL_, USER, PASSWORD);
      expect(found.calendars.map((calendar) => calendar.href)).toContain(here.href);
      expect(found.calendars.find((calendar) => calendar.href === here.href)?.name).toBe(
        here.project.name
      );

      const raw = await here.text(task.id);
      expect(raw).toContain("SUMMARY:Buy stamps");
      expect(raw).toContain("DESCRIPTION:Books of ten");
      expect(raw).toContain("STATUS:NEEDS-ACTION");

      const second = here.device();
      second.state = first.state;
      second.tasks = [];
      // A fresh device knows the calendar but has none of its tasks yet.
      const fresh = readState(first.state);
      second.state = {
        home: fresh.home,
        calendars: [
          {
            ...fresh.calendars[0],
            identities: undefined,
            state: { href: here.href, items: {} },
          },
        ],
      } satisfies CaldavState;
      await second.sync();
      expect(second.find("push-1")).toMatchObject({ title: "Buy stamps", notes: "Books of ten" });
      expect(here.uid("push-1")).not.toBe("push-1");
      expect(second.find("push-1")?.id).not.toBe(first.find("push-1")?.id);
    },
    ROUND_TRIP_TIMEOUT
  );

  test(
    "keeps an unacknowledged upload queued and recovers both tasks without duplicates",
    async () => {
      let failNext = true;
      const fetcher: Fetch = async (input, init) => {
        const response = await real(input, init);
        if (failNext && init?.method === "PUT" && response.ok) {
          failNext = false;
          // The remote server accepted it but the client never received the acknowledgement.
          return new Response(null, { status: 503 });
        }
        return response;
      };
      const here = place("retry");
      const first = await here.open(here.device(fetcher));
      first.save(
        newTask(here.project.id, "retry-1", "Review plans", { notes: "Keep notes after a retry" })
      );
      first.save(
        newTask(here.project.id, "retry-2", "Arrange a handoff", {
          due: { date: "2026-12-20", time: "15:30:00" },
          priority: 1,
        })
      );

      await first.sync(["A task could not be uploaded (503)."]);
      expect(first.outbox.size).toBe(1);
      await first.sync();
      expect(first.outbox.size).toBe(0);

      const second = here.device();
      const fresh = readState(first.state);
      second.state = {
        home: fresh.home,
        calendars: [
          { ...fresh.calendars[0], identities: undefined, state: { href: here.href, items: {} } },
        ],
      } satisfies CaldavState;
      await second.sync();
      expect(second.tasks.map(({ title }) => title).sort()).toEqual([
        "Arrange a handoff",
        "Review plans",
      ]);
      expect(second.find("retry-1")).toMatchObject({
        title: "Review plans",
        notes: "Keep notes after a retry",
      });
      expect(second.find("retry-2")).toMatchObject({
        title: "Arrange a handoff",
        due: { date: "2026-12-20", time: "15:30:00" },
        priority: 1,
      });
    },
    ROUND_TRIP_TIMEOUT
  );

  test("renaming and recolouring a project changes its calendar", async () => {
    const here = place("rename");
    const device = await here.open(here.device());
    device.project = { ...device.project, name: "Live renamed & <ok>", color: "teal" };
    await device.sync();
    const found = await discover(URL_, USER, PASSWORD);
    const calendar = found.calendars.find((row) => row.href === here.href);
    expect(calendar?.name).toBe("Live renamed & <ok>");
    expect(calendar?.color?.toLowerCase()).toBe("#158fad");
    expect(readState(device.state).calendars[0]).toMatchObject({
      name: "Live renamed & <ok>",
      color: "teal",
    });
  });

  test(
    "explicit reminder edits survive a restart and only remove the Taskies alarm",
    async () => {
      const here = place("alarms");
      await here.open(here.device());
      const uid = crypto.randomUUID();
      await here.put(uid, [
        "SUMMARY:Pick up",
        "DUE:20270102T110000Z",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "DESCRIPTION:Other app",
        "TRIGGER;RELATED=END:-PT5M",
        "X-KEEP:original",
        "END:VALARM",
      ]);
      const open = async (store: MemoryStore) => {
        const workspace = await Workspace.open(store);
        const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter() });
        return { workspace, sync };
      };
      const connect = async (store: MemoryStore) => {
        const device = await open(store);
        await device.sync.addAccount(
          { kind: "caldav", name: USER, url: URL_, username: USER, order: 0 },
          PASSWORD,
          {
            home: here.home,
            calendars: [
              {
                projectId: here.project.id,
                name: here.project.name,
                identities: undefined,
                state: { href: here.href, items: {} },
              },
            ],
          },
          { projects: { put: [here.project] } }
        );
        return device;
      };
      const store = new MemoryStore();
      const first = await connect(store);
      const [task] = first.workspace.snapshot().tasks;
      const reminder = { kind: "beforeDue", minutes: 15 } as const;
      await first.workspace.updateTask(task.id, {
        reminders: [reminder],
        reminderMode: "fiveTimes",
      });
      await first.workspace.updateTask(task.id, { title: "Pick up parcel" });
      const resumed = await open(store);
      await resumed.sync.runAll(true);
      expect((await store.loadDevice()).outbox).toEqual([]);
      const written = await here.text(uid);
      expect(written).toContain("X-KEEP:original");
      expect(written).toContain("X-TASKIES-REMINDER:BEFORE-15");
      const second = await connect(new MemoryStore());
      const snapshot = second.workspace.snapshot();
      expect(snapshot.tasks[0].reminders ?? []).toEqual([]);
      expect(
        calendarDelivery(snapshot.tasks, snapshot.projects, second.sync.getState().accounts)[0]
      ).toMatchObject({
        title: "Pick up parcel",
        reminders: [reminder],
      });
      await second.workspace.updateTask(snapshot.tasks[0].id, { notes: "Keep both alarms" });
      await second.sync.runAll(true);
      expect(await here.text(uid)).toContain("X-TASKIES-REMINDER:BEFORE-15");

      await resumed.sync.runAll(true);
      await resumed.workspace.updateTask(task.id, { reminders: [] });
      await resumed.sync.runAll(true);
      const removed = await here.text(uid);
      expect(removed).toContain("X-KEEP:original");
      expect(removed).not.toContain("X-TASKIES-REMINDER");
      expect(removed).toContain("Keep both alarms");
      await second.sync.runAll(true);
      const refreshed = second.workspace.snapshot();
      const delivered = calendarDelivery(
        refreshed.tasks,
        refreshed.projects,
        second.sync.getState().accounts
      );
      expect(delivered[0].reminders ?? []).toEqual([]);
    },
    ROUND_TRIP_TIMEOUT
  );

  test("a server side edit is pulled, and unknown properties survive a Taskies edit", async () => {
    const here = place("edit");
    const device = await here.open(here.device());
    device.save(newTask(here.project.id, "edit-1", "Original"));
    await device.sync();

    await here.put("edit-1", [
      "SUMMARY:Edited elsewhere",
      "LAST-MODIFIED:20270101T100000Z",
      "STATUS:NEEDS-ACTION",
      "X-CUSTOM-FLAG:keep-me",
      "X-OTHER;PARAM=1:also",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "DESCRIPTION:Reminder",
      "TRIGGER:-PT15M",
      "END:VALARM",
    ]);
    await device.sync();
    expect(device.find("edit-1")?.title).toBe("Edited elsewhere");

    const task = device.find("edit-1") as Task;
    device.save(updateTask(task, { title: "Edited here", notes: "More" }, tick()));
    await device.sync();

    const raw = (await here.text("edit-1")) ?? "";
    expect(raw).toContain("SUMMARY:Edited here");
    expect(raw).toContain("DESCRIPTION:More");
    expect(raw).toContain("X-CUSTOM-FLAG:keep-me");
    expect(raw).toContain("X-OTHER;PARAM=1:also");
    expect(raw).toContain("BEGIN:VALARM");
    expect(raw).toContain("TRIGGER:-PT15M");
  });

  test("completing a recurring task moves its DUE and never completes it", async () => {
    const here = place("repeat");
    const device = await here.open(here.device());
    const base = newTask(here.project.id, "repeat-1", "Water plants", {
      due: { date: "2026-12-10", time: null },
      recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
    });
    device.save(base);
    await device.sync();
    expect(await here.text("repeat-1")).toContain("RRULE:FREQ=WEEKLY");

    const { changed, rescheduled } = completeTree(
      device.tasks,
      "repeat-1",
      tick(),
      "2026-12-10T08:00:00"
    );
    expect(rescheduled?.date).toBe("2026-12-17");
    for (const task of changed) device.save(task);
    await device.sync();

    const raw = (await here.text("repeat-1")) ?? "";
    expect(raw).toContain("DUE;VALUE=DATE:20261217");
    expect(raw).not.toContain("STATUS:COMPLETED");
    expect(raw).not.toContain("COMPLETED:");
    expect(raw).toContain("STATUS:NEEDS-ACTION");
    expect(raw).toContain("RRULE:FREQ=WEEKLY");

    const other = here.device();
    const state = readState(device.state);
    other.state = {
      home: state.home,
      calendars: [
        { ...state.calendars[0], identities: undefined, state: { href: here.href, items: {} } },
      ],
    } satisfies CaldavState;
    await other.sync();
    expect(other.find("repeat-1")).toMatchObject({
      due: { date: "2026-12-17", time: null },
      completedAt: null,
    });
  });

  test("a pull settles pending changes: the later change wins and is not uploaded twice", async () => {
    const here = place("conflict");
    const device = await here.open(here.device());
    device.save(newTask(here.project.id, "conflict-1", "Start"));
    device.save(newTask(here.project.id, "conflict-2", "Start two"));
    await device.sync();

    await here.put("conflict-1", ["SUMMARY:Server wins", "LAST-MODIFIED:20300101T000000Z"]);
    device.save(updateTask(device.find("conflict-1") as Task, { title: "Device loses" }, tick()));
    await here.put("conflict-2", ["SUMMARY:Server loses", "LAST-MODIFIED:20200101T000000Z"]);
    device.save(updateTask(device.find("conflict-2") as Task, { title: "Device wins" }, tick()));
    await device.sync();

    expect(await here.text("conflict-1")).toContain("SUMMARY:Server wins");
    expect(await here.text("conflict-2")).toContain("SUMMARY:Device wins");
    expect(device.find("conflict-1")?.title).toBe("Server wins");
    expect(device.find("conflict-2")?.title).toBe("Device wins");
    expect(device.outbox.size).toBe(0);
  });

  test("a 412 between pull and push gives the later change", async () => {
    const here = place("race");
    const racing = new Map<string, string[]>();
    const statuses: number[] = [];
    // Another client writes just before the device's PUT, after the device pulled.
    const racer: Fetch = async (input, init) => {
      const uid = /\/([^/]+)\.ics$/.exec(String(input))?.[1];
      const lines = uid ? racing.get(uid) : undefined;
      if (init?.method === "PUT" && uid && lines) {
        racing.delete(uid);
        await here.put(uid, lines);
      }
      const response = await fetch(input, init);
      if (init?.method === "PUT") statuses.push(response.status);
      return response;
    };
    const device = await here.open(here.device(racer));
    device.save(newTask(here.project.id, "race-1", "Start"));
    device.save(newTask(here.project.id, "race-2", "Start two"));
    await device.sync();

    racing.set(here.uid("race-1"), ["SUMMARY:Server wins", "LAST-MODIFIED:20300101T000000Z"]);
    racing.set(here.uid("race-2"), ["SUMMARY:Server loses", "LAST-MODIFIED:20200101T000000Z"]);
    device.save(updateTask(device.find("race-1") as Task, { title: "Device loses" }, tick()));
    device.save(updateTask(device.find("race-2") as Task, { title: "Device wins" }, tick()));
    statuses.length = 0;
    await device.sync();

    expect(statuses).toContain(412);
    expect(await here.text("race-1")).toContain("SUMMARY:Server wins");
    expect(await here.text("race-2")).toContain("SUMMARY:Device wins");
    expect(device.find("race-1")?.title).toBe("Server wins");
    expect(device.find("race-2")?.title).toBe("Device wins");
    expect(device.outbox.size).toBe(0);
  });

  test.each([
    { label: "an unavailable response", status: 503, body: "", etag: null },
    { label: "an unreadable calendar", status: 200, body: "not iCalendar", etag: '"fresh"' },
    { label: "a response without an ETag", status: 200, body: null, etag: null },
  ])("keeps a queued deletion after $label on a conflict read", async (failure) => {
    const here = place("conflict-read");
    const id = "conflict-read-1";
    let failed = false;
    const fetcher: Fetch = async (input, init) => {
      if (!failed || !String(input).endsWith(here.resource(id))) return real(input, init);
      if (init?.method === "DELETE") return new Response(null, { status: 412 });
      if (init?.method === "GET") {
        const headers = failure.etag ? { etag: failure.etag } : undefined;
        return new Response(failure.body ?? (await here.text(id)), {
          status: failure.status,
          headers,
        });
      }
      return real(input, init);
    };
    const device = await here.open(here.device(fetcher));
    device.save(newTask(here.project.id, id, "Original task"));
    await device.sync();
    const state = device.state;
    device.remove(id);
    failed = true;

    await expect(device.sync()).rejects.toThrow();
    expect(device.state).toEqual(state);
    expect(device.outbox.has(id)).toBe(true);
    expect(await here.text(id)).toContain("SUMMARY:Original task");

    failed = false;
    await device.sync();
    expect(device.outbox.has(id)).toBe(false);
    expect(await here.text(id)).toBeNull();
  });

  test("deletes travel both ways", async () => {
    const here = place("delete");
    const device = await here.open(here.device());
    device.save(newTask(here.project.id, "del-1", "Local delete"));
    device.save(newTask(here.project.id, "del-2", "Remote delete"));
    await device.sync();
    expect(await here.text("del-1")).not.toBeNull();

    device.remove("del-1");
    await device.sync();
    expect(await here.text("del-1")).toBeNull();

    const response = await dav("DELETE", here.resource("del-2"));
    expect(response.status).toBeLessThan(300);
    await device.sync();
    expect(device.find("del-2")).toBeUndefined();
    expect(device.find("del-1")).toBeUndefined();
  });

  test("a delete and an edit at the same time keep the edit, whichever side made it", async () => {
    const here = place("crossed");
    const device = await here.open(here.device());
    device.save(newTask(here.project.id, "cross-1", "Deleted here"));
    device.save(newTask(here.project.id, "cross-2", "Deleted there"));
    await device.sync();

    device.remove("cross-1");
    await here.put("cross-1", ["SUMMARY:Edited there", "LAST-MODIFIED:20200101T000000Z"]);
    device.save(
      updateTask(device.find("cross-2") as Task, { title: "Edited here", notes: "Keep" }, tick())
    );
    expect((await dav("DELETE", here.resource("cross-2"))).status).toBeLessThan(300);
    await device.sync();

    expect(device.outbox.size).toBe(0);
    expect(device.find("cross-1")?.title).toBe("Edited there");
    expect(await here.text("cross-1")).toContain("SUMMARY:Edited there");
    expect(device.find("cross-2")?.title).toBe("Edited here");
    expect(await here.text("cross-2")).toContain("DESCRIPTION:Keep");
  });

  test("undoing a synced delete uploads the whole task again", async () => {
    const here = place("undo");
    const device = await here.open(here.device());
    const task = device.save(
      newTask(here.project.id, "undo-1", "Water plants", {
        notes: "Balcony first",
        priority: 2,
        due: { date: "2026-12-10", time: "08:00:00" },
        recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
      })
    );
    await device.sync();
    device.remove(task.id);
    await device.sync();
    expect(await here.text(task.id)).toBeNull();
    device.save(task);
    await device.sync();

    const other = here.device();
    const state = readState(device.state);
    other.state = {
      home: state.home,
      calendars: [
        { ...state.calendars[0], identities: undefined, state: { href: here.href, items: {} } },
      ],
    } satisfies CaldavState;
    await other.sync();
    const { title, notes, priority, due, recurrence } = task;
    expect(other.tasks).toHaveLength(1);
    expect(other.find(task.id)).toMatchObject({ title, notes, priority, due, recurrence });
  });

  test("a delete whose answer was lost finishes at the next sync", async () => {
    let lose = true;
    const fetcher: Fetch = async (input, init) => {
      const response = await real(input, init);
      if (!lose || init?.method !== "DELETE") return response;
      lose = false;
      return new Response(null, { status: 503 });
    };
    const here = place("lost");
    const device = await here.open(here.device(fetcher));
    device.save(newTask(here.project.id, "lost-1", "Delete me"));
    device.save(newTask(here.project.id, "lost-2", "Keep me"));
    await device.sync();
    device.remove("lost-1");
    await device.sync(["A task could not be uploaded (503)."]);
    expect(device.outbox.size).toBe(1);
    await device.sync();
    expect(device.outbox.size).toBe(0);
    expect(device.tasks.map(({ id }) => id)).toEqual(["lost-2"]);
    expect(await here.text("lost-2")).toContain("SUMMARY:Keep me");
  });

  test("the sync-token path pulls only changes and a quiet run pulls nothing", async () => {
    const here = place("token");
    const device = await here.open(here.device());
    device.save(newTask(here.project.id, "token-1", "One"));
    await device.sync();
    const marker = device.calendar();
    if (!marker?.syncToken) return; // The server has no sync-collection: the ctag test covers it.

    await device.sync();
    expect(device.last?.remote.tasks?.put ?? []).toEqual([]);

    await here.put("token-2", ["SUMMARY:Two", "LAST-MODIFIED:20261202T100000Z"]);
    await device.sync();
    expect(device.last?.remote.tasks?.put?.map((task) => task.title)).toEqual(["Two"]);
    expect(device.calendar()?.syncToken).not.toBe(marker.syncToken);
    expect(Object.keys(device.calendar()?.items ?? {}).length).toBe(2);
  });

  test("the ctag and ETag listing path finds changes and skips quiet runs", async () => {
    const here = place("ctag");
    const device = await here.open(here.device(withoutTokens));
    device.save(newTask(here.project.id, "ctag-1", "One"));
    await device.sync();

    await device.sync();
    expect(device.last?.remote.tasks?.put ?? []).toEqual([]);

    await here.put("ctag-2", ["SUMMARY:Two", "LAST-MODIFIED:20261202T100000Z"]);
    await device.sync();
    expect(device.find("ctag-2")?.title).toBe("Two");

    await here.put("ctag-2", ["SUMMARY:Two changed", "LAST-MODIFIED:20261203T100000Z"]);
    await device.sync();
    expect(device.find("ctag-2")?.title).toBe("Two changed");

    await dav("DELETE", here.resource("ctag-2"));
    await device.sync();
    expect(device.find("ctag-2")).toBeUndefined();
  });

  test("all-day, timed and time zone dues round trip", async () => {
    const here = place("dues");
    const device = await here.open(here.device());
    device.save(
      newTask(here.project.id, "due-day", "All day", { due: { date: "2026-12-11", time: null } })
    );
    device.save(
      newTask(here.project.id, "due-time", "Timed", {
        due: { date: "2026-12-12", time: "09:30:00" },
      })
    );
    await device.sync();
    expect(await here.text("due-day")).toContain("DUE;VALUE=DATE:20261211");
    expect(await here.text("due-time")).toMatch(/DUE(;TZID=[^:]+)?:20261212T093000/);

    // Another client: a timed due in Tokyo and one in UTC, shown in the device's zone.
    await here.put("due-tz", [
      "SUMMARY:Tokyo",
      "LAST-MODIFIED:20261202T100000Z",
      "DUE;TZID=Asia/Tokyo:20261210T090000",
    ]);
    await here.put("due-utc", [
      "SUMMARY:Utc",
      "LAST-MODIFIED:20261202T100000Z",
      "DUE:20261210T120000Z",
    ]);
    await here.put("due-date", [
      "SUMMARY:Date",
      "LAST-MODIFIED:20261202T100000Z",
      "DUE;VALUE=DATE:20261215",
    ]);
    await device.sync();

    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const shown = (iso: string) => {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).formatToParts(new Date(iso));
      const part = (type: string) => parts.find((item) => item.type === type)?.value;
      return {
        date: `${part("year")}-${part("month")}-${part("day")}`,
        time: `${part("hour")}:${part("minute")}:${part("second")}`,
      };
    };
    expect(device.find("due-tz")?.due).toEqual(shown("2026-12-10T00:00:00Z"));
    expect(device.find("due-utc")?.due).toEqual(shown("2026-12-10T12:00:00Z"));
    expect(device.find("due-date")?.due).toEqual({ date: "2026-12-15", time: null });

    // Editing a title keeps each due in the form the server had.
    const tokyo = device.find("due-tz") as Task;
    device.save(updateTask(tokyo, { title: "Tokyo edited" }, tick()));
    const utc = device.find("due-utc") as Task;
    device.save(updateTask(utc, { title: "Utc edited" }, tick()));
    await device.sync();
    expect(await here.text("due-tz")).toContain("DUE;TZID=Asia/Tokyo:20261210T090000");
    expect(await here.text("due-utc")).toContain("DUE:20261210T120000Z");
  });

  test("categories become labels and labels become categories", async () => {
    const here = place("labels");
    const device = await here.open(here.device());
    const errands = createLabel({ name: "errands", order: 1 }, "errands", tick());
    device.labels = [errands];
    device.save(newTask(here.project.id, "cat-1", "Labelled", { labels: ["errands"] }));
    await device.sync();
    expect(await here.text("cat-1")).toMatch(/CATEGORIES:errands/);

    await here.put("cat-2", [
      "SUMMARY:From elsewhere",
      "LAST-MODIFIED:20261202T100000Z",
      "CATEGORIES:Errands,Home Office",
    ]);
    await device.sync();
    const task = device.find("cat-2");
    expect(task?.labels).toContain("errands");
    expect(task?.labels).toContain("caldav-home-office");
    expect(device.labels.map((label) => label.id)).toContain("caldav-home-office");
  });

  test("a subtask travels as RELATED-TO", async () => {
    const here = place("subtask");
    const device = await here.open(here.device());
    device.save(newTask(here.project.id, "parent-1", "Parent"));
    device.save(newTask(here.project.id, "child-1", "Child", { parentId: "parent-1" }));
    await device.sync();
    const raw = (await here.text("child-1")) ?? "";
    expect(raw).toMatch(new RegExp(`RELATED-TO(;RELTYPE=PARENT)?:${here.uid("parent-1")}`));

    await here.put("child-2", [
      "SUMMARY:Second child",
      "LAST-MODIFIED:20261202T100000Z",
      `RELATED-TO;RELTYPE=PARENT:${here.uid("parent-1")}`,
    ]);
    await device.sync();
    expect(device.find("child-2")?.parentId).toBe("parent-1");
  });
});
