import { beforeAll, describe, expect, rs, test } from "@rstest/core";
import {
  type Account,
  createInbox,
  createProject,
  createTask,
  dueAlarms,
  type Task,
} from "@taskies/wasm";
import { newSyncState } from "@taskies/wasm/caldav";
import { loadTestCaldav, loadTestDomain } from "@test/domain";
import { calendarDelivery } from "@web/reminders/calendar";
import { MemoryStore } from "@web/store/memory";
import { emptySnapshot, type Snapshot, syncKey } from "@web/store/types";
import {
  CaldavAdapter,
  type CaldavState,
  CORS_HELP,
  discover,
  readState,
  reminderEdits,
  unsynced,
} from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import type { Fetch, Outgoing, RunInput } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCaldav();
});

const NOW = Date.UTC(2026, 11, 4, 9, 30);

const VTODO = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Example//EN",
  "BEGIN:VTODO",
  "UID:remote-1",
  "SUMMARY:Call the plumber",
  "LAST-MODIFIED:20261201T100000Z",
  "END:VTODO",
  "END:VCALENDAR",
  "",
].join("\r\n");

const PROPS = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
  <d:response>
    <d:href>/cal/tasks/</d:href>
    <d:propstat><d:prop>
      <d:displayname>Chores</d:displayname>
      <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
      <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
      <cs:getctag>c2</cs:getctag>
      <d:sync-token>t2</d:sync-token>
    </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`;

const REPORT = `<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/cal/tasks/remote-1.ics</d:href>
    <d:propstat><d:prop><d:getetag>"e1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:sync-token>t2</d:sync-token>
</d:multistatus>`;

const MULTIGET = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/cal/tasks/remote-1.ics</d:href>
    <d:propstat><d:prop><d:getetag>"e1"</d:getetag><c:calendar-data>${VTODO}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`;

type Call = { method: string; url: string; headers: Headers; body?: string };
type Route = (call: Call) => Response | undefined;

function davServer(routes: Route[]) {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const call = {
      method: init.method ?? "GET",
      url,
      headers: new Headers(init.headers),
      body: init.body as string | undefined,
    };
    calls.push(call);
    for (const route of routes) {
      const response = route(call);
      if (response) return response;
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, fetcher };
}

const multistatus = (body: string) => new Response(body, { status: 207 });

function on(method: string, path: string, answer: (call: Call) => Response, match = ""): Route {
  return (call) =>
    call.method === method &&
    new URL(call.url).pathname === path &&
    (call.body ?? "").includes(match)
      ? answer(call)
      : undefined;
}

// The live Sync engine reserves a wire UID for a new task before it writes anything.
const newTaskPut = /^\/cal\/(?:tasks|home)\/([a-f0-9-]{36})\.ics$/;
const createRemoteTask: Route = ({ method, url, headers, body }) => {
  const uid = newTaskPut.exec(new URL(url).pathname)?.[1];
  if (method !== "PUT" || !uid || headers.get("if-none-match") !== "*") return;
  expect(body).toContain(`UID:${uid}\r\n`);
  return new Response(null, { status: 201, headers: { etag: '"created"' } });
};

const account = (): Account => ({
  id: "c1",
  kind: "caldav",
  name: "Nextcloud",
  url: "https://dav.example.com/remote.php/dav",
  username: "sam",
  state: {
    calendars: [{ projectId: "work", name: "Chores", state: newSyncState("/cal/tasks/") }],
  } satisfies CaldavState,
  order: 0,
  createdAt: 1,
  updatedAt: 1,
});

function snapshot(tasks: Task[] = []): Snapshot {
  const work = { ...createProject({ name: "Chores", order: 1 }, "work", 1), account: "c1" };
  return { ...emptySnapshot(), projects: [createInbox("inbox", 1), work], tasks };
}

test.each([
  ["a missing title", "", "Untitled Task"],
  ["a title of 501 characters", "🌱".repeat(501), "🌱".repeat(500)],
])("keeps a calendar task with %s across a restart", async (_, title, displayed) => {
  const stored = account();
  const store = new MemoryStore();
  await store.write(
    { projects: { put: snapshot().projects } },
    {
      accounts: { put: [stored] },
      secrets: { put: [{ id: stored.id, secret: "app-password" }] },
    }
  );

  let etag = '"e1"';
  let token = "t2";
  let ics = title
    ? VTODO.replace("Call the plumber", title)
    : VTODO.replace("SUMMARY:Call the plumber\r\n", "");
  const answer = (xml: string) =>
    multistatus(xml.replaceAll('"e1"', etag).replaceAll("t2", token).replace(VTODO, ics));
  const { fetcher } = davServer([
    on("PROPFIND", "/cal/tasks/", () => answer(PROPS)),
    on("REPORT", "/cal/tasks/", () => answer(REPORT), "sync-collection"),
    on("REPORT", "/cal/tasks/", () => answer(MULTIGET), "calendar-multiget"),
  ]);
  const adapter = new CaldavAdapter(fetcher);
  const first = await Workspace.open(store);
  await (await Sync.open(first, store, { caldav: adapter })).run(stored.id, true);
  expect(first.snapshot().tasks.map((task) => task.title)).toEqual([displayed]);

  const reopened = await Workspace.open(store);
  const sync = await Sync.open(reopened, store, { caldav: adapter });
  expect(reopened.snapshot().tasks.map((task) => task.title)).toEqual([displayed]);
  ics = VTODO.replace("20261201T100000Z", "20261202T100000Z");
  etag = '"e2"';
  token = "t3";
  await sync.run(stored.id, true);
  expect(reopened.snapshot().tasks.map((task) => task.title)).toEqual(["Call the plumber"]);
});

function outgoing(task: Task | null, id = task?.id ?? "gone"): Outgoing {
  return {
    entry: {
      id: syncKey("c1", "tasks", id),
      account: "c1",
      kind: "tasks",
      record: id,
      version: 1,
      at: 1,
    },
    data: task as Outgoing["data"],
  };
}

function input(changes: Outgoing[], tasks: Task[] = []): RunInput {
  return {
    account: account(),
    secret: "app-password",
    changes,
    meta: new Map(),
    snapshot: snapshot(tasks),
    now: NOW,
  };
}

async function runCalendar(fetcher: Fetch, request: RunInput) {
  const adapter = new CaldavAdapter(fetcher);
  const current = () => true;
  const planned = await adapter.run(request, current);
  if (!planned.followUp) return planned;
  const before = readState(request.account.state).reserved?.entries ?? [];
  const after = readState(planned.state).reserved?.entries ?? [];
  if (after.length <= before.length) return planned;
  return adapter.run(
    { ...request, account: { ...request.account, state: planned.state } },
    current
  );
}

const local = () =>
  createTask(
    { projectId: "work", title: "New here", notes: "", due: null, order: 1 },
    "local-1",
    NOW
  );

function listing(responses: string): string {
  return `<d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`;
}

function collectionRow(href: string): string {
  return `<d:response><d:href>${href}</d:href><d:propstat>
    <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
    <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function missingRow(href: string): string {
  return `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
}

describe("CalDAV adapter", () => {
  test.each([
    "failed collection",
    "empty listing",
    "omitted live task",
    "incomplete confirmation",
    "contradictory confirmation",
    "unrecognized collection",
  ])("keeps the previous calendar after an ETag listing problem (%s)", async (fault) => {
    const href = "/cal/tasks/remote-1.ics";
    const collection = "/cal/tasks/";
    const task = { ...local(), id: "remote-1", title: "Call the plumber" };
    const run = input([], [task]);
    const original = readState(run.account.state);
    const calendar = original.calendars[0];
    calendar.state.ctag = "c1";
    calendar.state.items[href] = { etag: '"e1"', taskId: task.id, ics: VTODO };
    calendar.identities = { version: 1, bindings: [{ href, uid: task.id, id: task.id }] };
    const other = newSyncState("/cal/home/");
    other.syncToken = "t2";
    original.calendars.push({ projectId: "home", name: "Home", state: other });
    run.snapshot.projects.push({
      ...createProject({ name: "Home", order: 2 }, "home", 1),
      account: run.account.id,
    });
    run.account.state = original;

    const root = collectionRow(collection);
    let recovered = false;
    const { fetcher, calls } = davServer([
      on("PROPFIND", "/cal/home/", () => multistatus(PROPS.replace("/cal/tasks/", "/cal/home/"))),
      on(
        "PROPFIND",
        collection,
        () => {
          if (!recovered && fault === "failed collection") {
            return multistatus(
              listing(`<d:response><d:href>${collection}</d:href>
              <d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>`)
            );
          }
          if (!recovered && fault === "unrecognized collection") {
            return multistatus(
              listing(`<d:response><d:href>${collection}</d:href>
                <d:status>HTTP/1.1 200 OK</d:status></d:response>`)
            );
          }
          return multistatus(listing(!recovered && fault === "empty listing" ? "" : root));
        },
        "getetag"
      ),
      on("PROPFIND", collection, () =>
        multistatus(PROPS.replace("<d:sync-token>t2</d:sync-token>", ""))
      ),
      on(
        "REPORT",
        collection,
        () => {
          if (recovered) return multistatus(listing(missingRow(href)));
          if (fault === "omitted live task") return multistatus(MULTIGET);
          if (fault === "contradictory confirmation") {
            return multistatus(
              MULTIGET.replace("</d:multistatus>", `${missingRow(href)}</d:multistatus>`)
            );
          }
          return multistatus(listing(""));
        },
        "calendar-multiget"
      ),
    ]);
    const adapter = new CaldavAdapter(fetcher);
    const held = await adapter.run(run, () => true);
    expect(held.remote.tasks?.delete ?? []).toEqual([]);
    expect(readState(held.state).calendars[0]?.state).toEqual(calendar.state);
    expect(held.warnings).toHaveLength(1);
    if (["failed collection", "empty listing", "unrecognized collection"].includes(fault)) {
      expect(calls.some(({ method }) => method === "REPORT")).toBe(false);
    }

    recovered = true;
    const verified = await adapter.run(
      {
        ...run,
        account: { ...run.account, state: held.state },
      },
      () => true
    );
    expect(verified.remote.tasks?.delete).toEqual([task.id]);
    expect(readState(verified.state).calendars[0]?.state).toMatchObject({
      ctag: "c2",
      items: {},
    });
  });
  test("a large fallback deletion keeps the old marker until later pulls confirm the rest", async () => {
    const collection = "/cal/tasks/";
    const tasks = Array.from({ length: 101 }, (_, index) => ({
      ...local(),
      id: `remote-${index}`,
    }));
    const request = input([], tasks);
    const original = readState(request.account.state);
    const calendar = original.calendars[0];
    calendar.state.ctag = "c1";
    const bindings = tasks.map(({ id }) => ({ id, uid: id, href: `${collection}${id}.ics` }));
    for (const { href, uid } of bindings)
      calendar.state.items[href] = { etag: '"e1"', taskId: uid, ics: VTODO };
    calendar.identities = { version: 1, bindings };
    request.account.state = original;

    const { fetcher, calls } = davServer([
      on("PROPFIND", collection, () => multistatus(listing(collectionRow(collection))), "getetag"),
      on("PROPFIND", collection, () =>
        multistatus(PROPS.replace("<d:sync-token>t2</d:sync-token>", ""))
      ),
      on(
        "REPORT",
        collection,
        ({ body }) => {
          const hrefs = Array.from(
            body?.matchAll(/<d:href>(.*?)<\/d:href>/g) ?? [],
            ([, href]) => href ?? ""
          );
          return multistatus(listing(hrefs.map(missingRow).join("")));
        },
        "calendar-multiget"
      ),
    ]);
    const adapter = new CaldavAdapter(fetcher);
    const first = await adapter.run(request, () => true);
    const removed = new Set(first.remote.tasks?.delete);
    expect(removed.size).toBe(100);
    expect(readState(first.state).calendars[0]?.state.ctag).toBe("c1");
    expect(calls.filter(({ method }) => method === "REPORT")).toHaveLength(1);
    const remaining = tasks.filter(({ id }) => !removed.has(id));
    const second = await adapter.run(
      {
        ...request,
        account: { ...request.account, state: first.state },
        snapshot: snapshot(remaining),
      },
      () => true
    );
    expect(second.remote.tasks?.delete).toEqual(remaining.map(({ id }) => id));
    expect(readState(second.state).calendars[0]?.state).toMatchObject({ ctag: "c2", items: {} });
    expect(calls.filter(({ method }) => method === "REPORT")).toHaveLength(2);
  });

  for (const fault of [
    "",
    "source unavailable",
    "withheld",
    "source still exists",
    "target occupied",
  ]) {
    test(`an unsent reservation moves only after proving the source and target empty (${fault})`, async () => {
      const restored = account();
      const state = readState(restored.state);
      state.calendars.push({ name: "Home", projectId: "home", state: newSyncState("/cal/home/") });
      for (const c of state.calendars) c.state.syncToken = "t2";
      const task = { ...local(), projectId: "home" };
      state.reserved = {
        version: 1,
        entries: [{ id: task.id, projectId: "work", uid: "reserved" }],
      };
      const run = input([outgoing(task)], [task]);
      run.account = { ...restored, state };
      run.snapshot.projects.push({
        ...createProject({ name: "Home", order: 2 }, "home", 1),
        account: restored.id,
      });
      const { fetcher, calls } = davServer([
        on("PROPFIND", "/cal/tasks/", () =>
          fault === "source unavailable" ? new Response(null, { status: 503 }) : multistatus(PROPS)
        ),
        on("PROPFIND", "/cal/home/", () => multistatus(PROPS.replace("/cal/tasks/", "/cal/home/"))),
        on(
          "GET",
          "/cal/tasks/reserved.ics",
          () =>
            new Response(null, {
              status: fault === "source still exists" ? 200 : fault === "withheld" ? 403 : 404,
            })
        ),
        on(
          "GET",
          "/cal/home/reserved.ics",
          () => new Response(null, { status: fault === "target occupied" ? 200 : 404 })
        ),
        on(
          "PUT",
          "/cal/home/reserved.ics",
          () => new Response(null, { status: 201, headers: { etag: '"one"' } })
        ),
      ]);
      const adapter = new CaldavAdapter(fetcher);
      const first = await adapter.run(run, () => true);
      const writes = () => calls.filter((c) => ["DELETE", "PUT"].includes(c.method));
      expect(writes()).toEqual([]);
      expect(first.done).toEqual([]);
      expect(readState(first.state).reserved?.entries).toEqual([
        { id: task.id, projectId: fault ? "work" : "home", uid: "reserved" },
      ]);
      if (fault) {
        expect(first.warnings.length).toBeGreaterThan(0);
        expect(first.followUp).toBe(false);
        return;
      }
      expect(first.followUp).toBe(true);
      const second = await adapter.run(
        { ...run, account: { ...run.account, state: first.state } },
        () => true
      );
      expect(second.done).toEqual([outgoing(task).entry.id]);
      expect(writes()).toHaveLength(1);
      expect(writes()[0].body).toContain("UID:reserved");
      expect(readState(second.state).calendars[1]?.identities?.bindings).toMatchObject([
        { uid: "reserved", id: task.id },
      ]);
    });
  }

  for (const duplicate of [false, true]) {
    test(`same-account tasks survive reopening, edit and delete when another calendar has ${duplicate ? "the same UID" : "a different UID"}`, async () => {
      const stored = account();
      readState(stored.state).calendars.push({
        name: "Home",
        projectId: "home",
        state: newSyncState("/cal/home/"),
      });
      const before = snapshot();
      before.projects.push({
        ...createProject({ name: "Home", order: 2 }, "home", 1),
        account: stored.id,
      });
      const store = new MemoryStore();
      await store.write(
        { projects: { put: before.projects } },
        {
          accounts: { put: [stored] },
          secrets: { put: [{ id: stored.id, secret: "app-password" }] },
        }
      );
      const other = (xml: string) =>
        multistatus(
          xml
            .replaceAll("/cal/tasks/", "/cal/home/")
            .replaceAll("remote-1.ics", "another.ics")
            .replace("UID:remote-1", duplicate ? "UID:remote-1" : "UID:remote-2")
            .replace("Call the plumber", "Buy milk")
            .replace('"e1"', '"home1"')
        );
      const { fetcher, calls } = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
        on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
        on("REPORT", "/cal/tasks/", () => multistatus(MULTIGET), "calendar-multiget"),
        on("PROPFIND", "/cal/home/", () => other(PROPS)),
        on("REPORT", "/cal/home/", () => other(REPORT), "sync-collection"),
        on("REPORT", "/cal/home/", () => other(MULTIGET), "calendar-multiget"),
        on("DELETE", "/cal/home/another.ics", () => new Response(null, { status: 204 })),
        on(
          "PUT",
          "/cal/home/another.ics",
          () => new Response(null, { status: 204, headers: { etag: '"home2"' } })
        ),
      ]);
      const adapter = new CaldavAdapter(fetcher);
      const first = await Workspace.open(store);
      const initialSync = await Sync.open(first, store, { caldav: adapter });
      await initialSync.run(stored.id, true);
      const pulled = (await store.load()).tasks;
      expect(pulled.map(({ projectId, title }) => [projectId, title]).sort()).toEqual([
        ["home", "Buy milk"],
        ["work", "Call the plumber"],
      ]);
      expect(new Set(pulled.map(({ id }) => id)).size).toBe(2);

      const workspace = await Workspace.open(store);
      const sync = await Sync.open(workspace, store, { caldav: adapter });
      await sync.run(stored.id, true);
      expect(
        workspace
          .snapshot()
          .tasks.map(({ id }) => id)
          .sort()
      ).toEqual(pulled.map(({ id }) => id).sort());
      const home = pulled.find(({ projectId }) => projectId === "home");
      if (!home) throw new Error("Home task missing");
      const rename = "Buy milk and eggs";
      await workspace.updateTask(home.id, { title: rename });
      expect((await store.loadDevice()).outbox).toHaveLength(1);
      await sync.run(stored.id, true);
      expect(sync.getState().status[stored.id]?.message).toBeUndefined();
      expect(workspace.task(home.id)?.title).toBe(rename);
      expect((await store.loadDevice()).outbox).toEqual([]);
      await workspace.deleteTask(home.id);
      await sync.run(stored.id, true);

      const mutations = calls.filter(({ method }) => method === "PUT" || method === "DELETE");
      expect(
        mutations.map(({ method, url, headers }) => [
          method,
          new URL(url).pathname,
          headers.get("if-match"),
        ])
      ).toEqual([
        ["PUT", "/cal/home/another.ics", '"home1"'],
        ["DELETE", "/cal/home/another.ics", '"home2"'],
      ]);
      expect(mutations[0]?.body).toContain(`UID:${duplicate ? "remote-1" : "remote-2"}\r\n`);
      expect(mutations[0]?.body).toContain(`SUMMARY:${rename}`);
      expect((await store.load()).tasks.map(({ title }) => title)).toEqual(["Call the plumber"]);
      expect((await store.loadDevice()).outbox).toEqual([]);
    });
  }
  for (const action of ["edit", "delete", "new list"]) {
    test(`a duplicate UID holds a queued ${action} but not a different task`, async () => {
      const stored = account();
      const calendars = readState(stored.state).calendars;
      const [first] = calendars;
      first.state.syncToken = "t2";
      first.state.items["/cal/tasks/remote-1.ics"] = {
        taskId: "remote-1",
        etag: '"e1"',
        ics: VTODO,
      };
      const second = newSyncState("/cal/home/");
      if (action !== "new list") {
        second.syncToken = "t2";
        second.items["/cal/home/another.ics"] = {
          taskId: "remote-1",
          etag: '"home1"',
          ics: VTODO.replace("Call the plumber", "Buy milk"),
        };
      }
      calendars.push({ name: "Home", projectId: "home", state: second });
      const edited = { ...local(), projectId: "home", id: "remote-1", title: "Local edit" };
      const deleted = action === "delete";
      const blocked = outgoing(deleted ? null : edited, edited.id);
      const run = input([blocked, outgoing(local())], deleted ? [local()] : [edited, local()]);
      run.account = stored;
      run.snapshot.projects.push({
        ...createProject({ name: "Home", order: 2 }, "home", 1),
        account: stored.id,
      });
      const other = (xml: string) =>
        multistatus(
          xml
            .replaceAll("/cal/tasks/", "/cal/home/")
            .replaceAll("remote-1.ics", "another.ics")
            .replace("Call the plumber", "Buy milk")
        );
      const { fetcher, calls } = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
        on("REPORT", "/cal/tasks/", () => multistatus(MULTIGET), "calendar-multiget"),
        on("PROPFIND", "/cal/home/", () => other(PROPS)),
        on("REPORT", "/cal/home/", () => other(REPORT), "sync-collection"),
        on("REPORT", "/cal/home/", () => other(MULTIGET), "calendar-multiget"),
        on("DELETE", "/cal/tasks/remote-1.ics", () => new Response(null, { status: 204 })),
        createRemoteTask,
      ]);
      const output = await runCalendar(fetcher, run);
      expect(
        calls
          .filter((call) => ["PUT", "DELETE"].includes(call.method))
          .map((call) => new URL(call.url).pathname)
      ).toEqual([expect.stringMatching(newTaskPut)]);
      expect(output.done).toEqual([outgoing(local()).entry.id]);
      expect(output.warnings.join(" ")).toMatch(/Chores.*Home/);
      expect(output.remote.tasks?.put ?? []).toEqual([]);
      expect(output.remote.tasks?.delete ?? []).toEqual([]);

      // The edited resource vanishes. Its tombstone must not settle the outbox
      // or make the other calendar's task the new target of an edit or delete.
      const gone = `<d:multistatus xmlns:d="DAV:">
        <d:response><d:href>/cal/home/another.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>
        <d:sync-token>t3</d:sync-token>
      </d:multistatus>`;
      const after = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
        on("PROPFIND", "/cal/home/", () => other(PROPS.replace("t2", "t3"))),
        on("REPORT", "/cal/home/", () => multistatus(gone), "sync-collection"),
        on("REPORT", "/cal/tasks/", () => multistatus(MULTIGET), "calendar-multiget"),
      ]);
      run.account = { ...stored, state: output.state };
      run.changes = [blocked];
      for (let attempt = 0; attempt < 2; attempt++) {
        const retry = await runCalendar(after.fetcher, run);
        expect(retry.done).toEqual([]);
        expect(retry.warnings.join(" ")).toContain("stays queued");
        expect(retry.remote.tasks).toBeUndefined();
        run.account = { ...stored, state: retry.state };
      }
      expect(after.calls.filter(({ method }) => ["PUT", "DELETE"].includes(method))).toEqual([]);
    });
  }

  test("a forbidden entry retries independently of its list marker and the other lists", async () => {
    const stored = account();
    const calendars = readState(stored.state).calendars;
    const [work] = calendars;
    if (!work) throw new Error("missing fixture calendar");
    const href = "/cal/tasks/blocked.ics";
    const privateReminder = { kind: "beforeDue", minutes: 7 } as const;
    const blocked = {
      ...local(),
      id: "blocked",
      title: "Queued edit",
      reminders: [privateReminder],
    };
    const previous = VTODO.replace("remote-1", blocked.id).replace(
      "END:VTODO",
      "DUE:20261215T120000Z\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;RELATED=END:-PT15M\r\nDESCRIPTION:Desk\r\nEND:VALARM\r\nEND:VTODO"
    );
    const item = { etag: '"old"', taskId: blocked.id, ics: previous };
    work.state.items[href] = item;
    work.identities = { version: 1, bindings: [{ href, id: blocked.id, uid: blocked.id }] };
    work.state.syncToken = "t1";
    calendars.push({ name: "Home", projectId: "home", state: newSyncState("/cal/home/") });
    stored.state = { calendars };
    const pending = local();
    const before = snapshot([blocked, pending]);
    before.projects.push({
      ...createProject({ name: "Home", order: 2 }, "home", 1),
      account: stored.id,
    });
    const store = new MemoryStore();
    await store.write(
      { projects: { put: before.projects }, tasks: { put: before.tasks } },
      {
        accounts: { put: [stored] },
        secrets: { put: [{ id: stored.id, secret: "app-password" }] },
        outbox: { put: [outgoing(blocked).entry, outgoing(pending).entry] },
      }
    );
    const workspace = await Workspace.open(store);
    const other = (xml: string) =>
      multistatus(xml.replaceAll("/tasks/", "/home/").replaceAll("remote-1", "other"));
    const changed = `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 200 OK</d:status></d:response>`;
    const refused = `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>`;
    let readable = false;
    const { fetcher, calls } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(REPORT.replace("<d:sync-token>", `${changed}<d:sync-token>`)),
        "sync-collection"
      ),
      on(
        "REPORT",
        "/cal/tasks/",
        ({ body }) => {
          if (readable) return multistatus(MULTIGET.replaceAll("remote-1", blocked.id));
          const answer = body?.includes("remote-1")
            ? MULTIGET
            : '<d:multistatus xmlns:d="DAV:"></d:multistatus>';
          return multistatus(answer.replace("</d:multistatus>", `${refused}</d:multistatus>`));
        },
        "calendar-multiget"
      ),
      on("PROPFIND", "/cal/home/", () => other(PROPS)),
      on("REPORT", "/cal/home/", () => other(REPORT), "sync-collection"),
      on("REPORT", "/cal/home/", () => other(MULTIGET), "calendar-multiget"),
      createRemoteTask,
      on("PUT", href, () => new Response(null, { status: 204 })),
    ]);
    const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
    for (let run = 0; run < 3; run++) {
      await sync.run(stored.id, true);
      expect(sync.getState().status[stored.id]).toMatchObject({
        status: "synced",
        message: expect.stringMatching(/Chores.*blocked\.ics/),
      });
      const imported = workspace
        .snapshot()
        .tasks.filter(({ title }) => title === "Call the plumber");
      expect(imported.map(({ projectId }) => projectId).sort()).toEqual(["home", "work"]);
      expect(new Set(imported.map(({ id }) => id)).size).toBe(2);
      expect(workspace.task(blocked.id)?.title).toBe(blocked.title);
      const device = await store.loadDevice();
      const calendar = readState(device.accounts[0]?.state).calendars[0];
      const state = calendar?.state;
      expect(calendar?.retry).toEqual([href]);
      expect(calendarDelivery([blocked], before.projects, device.accounts)[0].reminders).toEqual([
        { kind: "beforeDue", minutes: 15 },
        privateReminder,
      ]);
      expect(workspace.task(blocked.id)?.reminders).toEqual([privateReminder]);
      expect(state?.syncToken).toBe("t2");
      expect(state?.items[href]).toEqual(item);
      expect(device.outbox).toEqual([outgoing(blocked).entry]);
    }
    expect(
      calls.filter(({ method }) => method === "PUT").map((call) => new URL(call.url).pathname)
    ).toEqual([expect.stringMatching(newTaskPut)]);
    readable = true;
    await sync.run(stored.id, true);
    expect(sync.getState().status[stored.id]?.message).toBeUndefined();
    const recovered = await store.loadDevice();
    expect(recovered.outbox).toEqual([]);
    expect(readState(recovered.accounts[0]?.state).calendars[0]?.retry).toBeUndefined();
    expect(calendarDelivery([blocked], before.projects, recovered.accounts)[0].reminders).toEqual([
      privateReminder,
    ]);
    expect(workspace.task(blocked.id)?.reminders).toEqual([privateReminder]);
    expect(calls.filter(({ body }) => body?.includes(href))).toHaveLength(4);
    expect(calls.filter(({ body }) => body?.includes("remote-1.ics"))).toHaveLength(1);
    expect(
      calls
        .find(({ method, url }) => method === "PUT" && url.endsWith(href))
        ?.headers.get("if-match")
    ).toBe('"e1"');
  });

  test("rejects two live hrefs with one UID inside the same calendar", async () => {
    const duplicate = (xml: string) => {
      const row = xml.slice(xml.indexOf("<d:response>"), xml.indexOf("</d:response>") + 13);
      return multistatus(xml.replace(row, row + row.replace("remote-1.ics", "other.ics")));
    };
    const { fetcher, calls } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("REPORT", "/cal/tasks/", () => duplicate(REPORT), "sync-collection"),
      on("REPORT", "/cal/tasks/", () => duplicate(MULTIGET), "calendar-multiget"),
    ]);
    await expect(runCalendar(fetcher, input([]))).rejects.toThrow("same UID");
    expect(calls.filter(({ method }) => ["PUT", "DELETE"].includes(method))).toEqual([]);
  });

  test.each([[503], [403, 403], [403, 404]])(
    "rejects ambiguous or temporary multiget answers %j",
    async (...statuses) => {
      const items = statuses
        .map(
          (status) =>
            `<d:response><d:href>/cal/tasks/remote-1.ics</d:href><d:status>HTTP/1.1 ${status} Error</d:status></d:response>`
        )
        .join("");
      const { fetcher } = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
        on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
        on(
          "REPORT",
          "/cal/tasks/",
          () => multistatus(`<d:multistatus xmlns:d="DAV:">${items}</d:multistatus>`),
          "calendar-multiget"
        ),
      ]);
      await expect(runCalendar(fetcher, input([]))).rejects.toThrow("incomplete calendar update");
    }
  );

  test("a failed list keeps its marker and pending upload while another list syncs", async () => {
    const pending = local();
    const run = input([outgoing(pending)], [pending]);
    run.snapshot.projects.push({
      ...createProject({ name: "Home", order: 2 }, "home", 1),
      account: run.account.id,
    });
    const calendars = readState(run.account.state).calendars;
    calendars.push({ name: "Home", projectId: "home", state: newSyncState("/cal/home/") });
    run.account.state = { calendars };
    const { fetcher, calls } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus('<d:multistatus xmlns:d="DAV:"/>'),
        "calendar-multiget"
      ),
      on("PROPFIND", "/cal/home/", () => multistatus(PROPS.replace("/tasks/", "/home/"))),
      on(
        "REPORT",
        "/cal/home/",
        () => multistatus(REPORT.replace("/tasks/", "/home/")),
        "sync-collection"
      ),
      on(
        "REPORT",
        "/cal/home/",
        () => multistatus(MULTIGET.replace("/tasks/", "/home/")),
        "calendar-multiget"
      ),
    ]);
    const output = await runCalendar(fetcher, run);
    expect(output.warnings.join(" ")).toContain("Chores");
    expect(readState(output.state).calendars[0]).toMatchObject(calendars[0]);
    expect(output.remote.tasks?.put?.[0]?.projectId).toBe("home");
    expect(output.done).toEqual([]);
    expect(calls.some(({ method }) => method === "PUT")).toBe(false);
  });

  test.each([404, 410, 503])("reports HTTP %i without blocking another list", async (status) => {
    const pending = local();
    const run = input([outgoing(pending)], [pending]);
    run.snapshot.projects.push({
      ...createProject({ name: "Home", order: 2 }, "home", 1),
      account: run.account.id,
    });
    const calendars = readState(run.account.state).calendars;
    calendars.push({ name: "Home", projectId: "home", state: newSyncState("/cal/home/") });
    const { fetcher, calls } = davServer([
      on("PROPFIND", "/cal/tasks/", () => new Response("private DAV reply", { status })),
      on("PROPFIND", "/cal/home/", () => multistatus(PROPS.replaceAll("/tasks/", "/home/"))),
      on(
        "REPORT",
        "/cal/home/",
        () => multistatus(REPORT.replaceAll("/tasks/", "/home/")),
        "sync-collection"
      ),
      on(
        "REPORT",
        "/cal/home/",
        () => multistatus(MULTIGET.replaceAll("/tasks/", "/home/")),
        "calendar-multiget"
      ),
    ]);
    const warn = rs.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const output = await runCalendar(fetcher, run);
      const warning = output.warnings.join(" ");
      expect(warning).toContain("Could not sync Chores");
      expect(warning).toContain(String(status));
      expect(warning).not.toContain("private DAV reply");
      if (status === 503) {
        expect(warning).toContain("Sync will retry");
      } else {
        expect(warning).toContain("Stop Syncing under Task Lists");
        expect(warning).not.toContain("Sync will retry");
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warn.mock.calls[0]?.[0])).toEqual({
        timestamp: expect.any(String),
        level: "warn",
        service: "web",
        message: "web.sync.caldav.list.failed",
        kind: "http",
        status,
      });
      expect(readState(output.state).calendars[0]).toMatchObject(calendars[0]);
      expect(output.remote.tasks?.put?.[0]?.projectId).toBe("home");
      expect(output.remote.tasks?.delete).toBeUndefined();
      expect(output.done).toEqual([]);
      expect(calls.every(({ method }) => method === "PROPFIND" || method === "REPORT")).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("a single removed list gives recovery guidance when the account cannot sync", async () => {
    const { fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => new Response("private DAV reply", { status: 410 })),
    ]);
    await expect(runCalendar(fetcher, input([]))).rejects.toThrow(
      "The task list is no longer available on the server (HTTP 410). Use Stop Syncing"
    );
  });

  test("a partial pull preserves stored tasks and queued edits until another run can retry", async () => {
    const stored = account();
    const [calendar] = readState(stored.state).calendars;
    if (!calendar) throw new Error("missing fixture calendar");
    calendar.state.syncToken = "t1";
    calendar.state.items["/cal/tasks/remote-1.ics"] = {
      etag: '"e0"',
      taskId: "remote-1",
      ics: VTODO,
    };
    calendar.identities = {
      version: 1,
      bindings: [{ href: "/cal/tasks/remote-1.ics", id: "remote-1", uid: "remote-1" }],
    };
    const original = { ...local(), id: "remote-1", title: "Before the update" };
    const pending = local();
    const before = snapshot([original, pending]);
    const healthy = { ...account(), id: "healthy", url: "https://other.example.com", state: {} };
    const store = new MemoryStore();
    await store.write(
      { projects: { put: before.projects }, tasks: { put: before.tasks } },
      {
        accounts: { put: [stored, healthy] },
        secrets: { put: [stored, healthy].map(({ id }) => ({ id, secret: "app-password" })) },
        outbox: { put: [outgoing(pending).entry] },
      }
    );
    const workspace = await Workspace.open(store);
    let complete = false;
    const { fetcher, calls } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
      on(
        "REPORT",
        "/cal/tasks/",
        () =>
          multistatus(
            complete
              ? MULTIGET
              : MULTIGET.replace(`<c:calendar-data>${VTODO}</c:calendar-data>`, "")
          ),
        "calendar-multiget"
      ),
      createRemoteTask,
    ]);
    const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
    await sync.runAll(true);
    expect(sync.getState().status[stored.id]?.status).toBe("error");
    expect(sync.getState().status[healthy.id]?.status).toBe("synced");
    expect((await store.load()).tasks).toEqual(before.tasks);
    const failed = await store.loadDevice();
    const failedState = readState(failed.accounts.find(({ id }) => id === stored.id)?.state);
    expect(failedState.calendars).toEqual(readState(stored.state).calendars);
    const reservation = failedState.reserved?.entries[0];
    expect(failedState.reserved?.entries).toEqual([
      { id: pending.id, projectId: pending.projectId, uid: expect.any(String) },
    ]);
    expect(failed.outbox).toEqual([outgoing(pending).entry]);
    expect(calls.some(({ method }) => method === "PUT")).toBe(false);

    complete = true;
    await sync.run(stored.id, true);
    const retried = await store.loadDevice();
    expect(workspace.task(original.id)?.title).toBe("Call the plumber");
    expect(workspace.task(pending.id)?.title).toBe(pending.title);
    expect(
      readState(retried.accounts.find(({ id }) => id === stored.id)?.state).calendars[0]?.state
        .syncToken
    ).toBe("t2");
    expect(retried.outbox).toEqual([]);
    const writes = calls.filter(({ method }) => method === "PUT" || method === "DELETE");
    expect(writes.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ["PUT", `/cal/tasks/${reservation?.uid}.ics`],
    ]);
    expect(
      calls.filter(({ body }) => body?.includes("<d:sync-token>t1</d:sync-token>"))
    ).toHaveLength(2);
  });

  test("pulls with sync-collection and pushes a new task", async () => {
    const { calls, fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
      on("REPORT", "/cal/tasks/", () => multistatus(MULTIGET), "calendar-multiget"),
      createRemoteTask,
    ]);
    const task = local();
    const output = await runCalendar(fetcher, input([outgoing(task)], [task]));

    expect(calls[0]?.headers.get("authorization")).toBe(`Basic ${btoa("sam:app-password")}`);
    expect(calls[0]?.headers.get("depth")).toBe("0");
    expect(output.remote.tasks?.put?.map((row) => [row.id, row.title, row.projectId])).toEqual([
      [expect.any(String), "Call the plumber", "work"],
    ]);
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.headers.get("if-none-match")).toBe("*");
    expect(put?.body).toContain("SUMMARY:New here");
    expect(output.done).toEqual([syncKey("c1", "tasks", "local-1")]);
    const [calendar] = (output.state as CaldavState).calendars;
    expect(calendar?.state.syncToken).toBe("t2");
    const href = new URL(put?.url ?? "").pathname;
    expect(href).toMatch(newTaskPut);
    expect(calendar?.identities?.bindings).toEqual(
      expect.arrayContaining([
        { href, uid: newTaskPut.exec(href)?.[1], id: task.id },
        { href: "/cal/tasks/remote-1.ics", uid: "remote-1", id: output.remote.tasks?.put?.[0]?.id },
      ])
    );
    expect(output.remote.tasks?.put?.[0]?.id).not.toBe("remote-1");
  });

  test("a newer server copy settles a pending change in the pull and is not overwritten", async () => {
    const newer = VTODO.replace("Call the plumber", "Plumber called").replace(
      "20261201T100000Z",
      "20261210T100000Z"
    );
    const multiget = MULTIGET.replace(VTODO, newer);
    const stored = {
      ...account(),
      state: {
        calendars: [
          {
            projectId: "work",
            name: "Chores",
            identities: {
              version: 1,
              bindings: [{ href: "/cal/tasks/remote-1.ics", uid: "remote-1", id: "local-remote" }],
            },
            state: {
              ...newSyncState("/cal/tasks/"),
              items: {
                "/cal/tasks/remote-1.ics": { etag: '"e0"', taskId: "remote-1", ics: VTODO },
              },
            },
          },
        ],
      },
    };
    const { calls, fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
      on("REPORT", "/cal/tasks/", () => multistatus(multiget), "calendar-multiget"),
      on("PUT", "/cal/tasks/remote-1.ics", () => new Response(null, { status: 204 })),
    ]);
    const edited = createTask(
      { projectId: "work", title: "Mine", notes: "", due: null, order: 0 },
      "local-remote",
      NOW
    );
    const output = await runCalendar(fetcher, {
      ...input([outgoing(edited)], [edited]),
      account: stored,
    });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(output.remote.tasks?.put?.map((row) => row.title)).toEqual(["Plumber called"]);
    expect(output.done).toEqual([syncKey("c1", "tasks", "local-remote")]);
  });

  test("a 412 fetches the server copy and the later change wins", async () => {
    const stored = {
      ...account(),
      state: {
        calendars: [
          {
            projectId: "work",
            name: "Chores",
            identities: {
              version: 1,
              bindings: [{ href: "/cal/tasks/remote-1.ics", uid: "remote-1", id: "local-remote" }],
            },
            state: {
              ...newSyncState("/cal/tasks/"),
              ctag: "c2",
              syncToken: "t2",
              items: {
                "/cal/tasks/remote-1.ics": { etag: '"e0"', taskId: "remote-1", ics: VTODO },
              },
            },
          },
        ],
      },
    };
    const newer = VTODO.replace("Call the plumber", "Plumber called").replace(
      "20261201T100000Z",
      "20261210T100000Z"
    );
    const { fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("PUT", "/cal/tasks/remote-1.ics", () => new Response(null, { status: 412 })),
      on(
        "GET",
        "/cal/tasks/remote-1.ics",
        () => new Response(newer, { headers: { etag: '"e3"' } })
      ),
    ]);
    const edited = {
      ...createTask(
        { projectId: "work", title: "Mine", notes: "", due: null, order: 0 },
        "local-remote",
        NOW
      ),
    };
    const output = await runCalendar(fetcher, {
      ...input([outgoing(edited)], [edited]),
      account: stored,
    });
    expect(output.remote.tasks?.put?.map((row) => row.title)).toEqual(["Plumber called"]);
    expect(output.done).toEqual([syncKey("c1", "tasks", "local-remote")]);
  });

  test.each([true, false])(
    "protects a concurrent edit after a PUT without an ETag (multiget ETag: %s)",
    async (refills) => {
      const href = "/cal/tasks/remote-1.ics";
      const concurrent = VTODO.replace("Call the plumber", "Concurrent server edit").replace(
        "20261201T100000Z",
        "20300101T000000Z"
      );
      let stored: string | undefined;
      let revision = 0;
      let putCount = 0;
      let rehydrating = false;
      const etag = () => `"rev-${revision}"`;
      const marker = (xml: string) => xml.replace("<d:sync-token>t2", `<d:sync-token>t${revision}`);
      const { calls, fetcher } = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(marker(PROPS))),
        on(
          "REPORT",
          "/cal/tasks/",
          () =>
            multistatus(
              marker(
                stored
                  ? REPORT.replace('"e1"', etag())
                  : REPORT.replace(/<d:response>[\s\S]*?<\/d:response>/, "")
              )
            ),
          "sync-collection"
        ),
        on(
          "REPORT",
          "/cal/tasks/",
          () => {
            const result = MULTIGET.replace(VTODO, stored ?? "").replace(
              '<d:getetag>"e1"</d:getetag>',
              putCount === 2 && !refills && !rehydrating ? "" : `<d:getetag>${etag()}</d:getetag>`
            );
            if (putCount === 2 && revision === 2) {
              // The pull captured rev-2, but another client edits before this device may upload.
              stored = concurrent;
              revision++;
            }
            return multistatus(result);
          },
          "calendar-multiget"
        ),
        on("PUT", href, ({ body, headers }) => {
          putCount++;
          const ifMatch = headers.get("if-match");
          if ((ifMatch && ifMatch !== etag()) || (headers.get("if-none-match") === "*" && stored)) {
            return new Response(null, { status: 412 });
          }
          stored = body;
          revision++;
          // Even a successful response can omit an ETag, for example if the server transforms the body.
          return new Response(null, { status: putCount === 1 ? 201 : 204 });
        }),
        on("GET", href, () => new Response(stored, { status: 200, headers: { etag: etag() } })),
      ]);
      const adapter = new CaldavAdapter(fetcher);
      const first = { ...local(), title: "Create locally" };
      const initial = input([outgoing(first)], [first]);
      initial.account.state = {
        ...readState(initial.account.state),
        reserved: { version: 1, entries: [{ id: first.id, uid: "remote-1", projectId: "work" }] },
      };
      const created = await adapter.run(initial, () => true);
      expect(calls.find(({ method }) => method === "PUT")?.headers.get("if-none-match")).toBe("*");

      const second = { ...first, updatedAt: NOW + 60_000, title: "Edit existing locally" };
      const updated = await adapter.run(
        {
          ...input([outgoing(second)], [second]),
          account: { ...account(), state: created.state },
        },
        () => true
      );
      expect(calls.filter(({ method }) => method === "PUT")[1]?.headers.get("if-match")).toBe(
        '"rev-1"'
      );
      expect(readState(updated.state).calendars[0]?.state.items[href]?.etag).toBe("");

      const third = { ...second, updatedAt: NOW + 120_000, title: "Edit from stale local base" };
      const outcome = await adapter.run(
        {
          ...input([outgoing(third)], [third]),
          account: { ...account(), state: updated.state },
        },
        () => true
      );
      const stalePut = calls.filter(({ method }) => method === "PUT")[2];
      expect(stored, `third PUT If-Match: ${stalePut?.headers.get("if-match")}`).toContain(
        "SUMMARY:Concurrent server edit"
      );
      if (refills) {
        expect(stalePut?.headers.get("if-match")).toBe('"rev-2"');
      } else {
        expect(stalePut).toBeUndefined();
        expect(outcome.done).toEqual([]);
        const held = readState(outcome.state).calendars[0]?.state;
        expect(held?.syncToken).toBeUndefined();
        expect(held?.ctag).toBeUndefined();

        rehydrating = true;
        const newer = { ...third, updatedAt: Date.UTC(2031, 0, 1) };
        const retry = await adapter.run(
          {
            ...input([outgoing(newer)], [newer]),
            account: { ...account(), state: outcome.state },
          },
          () => true
        );
        expect(calls.filter(({ method }) => method === "PUT")[2]?.headers.get("if-match")).toBe(
          '"rev-3"'
        );
        expect(retry.done).toEqual([outgoing(newer).entry.id]);
      }
    }
  );

  test.each(["", 'W/"weak"', "*"])(
    "queues deletion when the cached version is unusable (%s)",
    async (etag) => {
      const stored = account();
      const [calendar] = readState(stored.state).calendars;
      if (!calendar) throw new Error("missing fixture calendar");
      calendar.state.syncToken = "t2";
      calendar.state.ctag = "c2";
      calendar.state.items["/cal/tasks/remote-1.ics"] = { etag, taskId: "remote-1", ics: VTODO };
      calendar.identities = {
        version: 1,
        bindings: [{ href: "/cal/tasks/remote-1.ics", uid: "remote-1", id: "local-remote" }],
      };
      const { fetcher, calls } = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      ]);
      const output = await runCalendar(fetcher, {
        ...input([outgoing(null, "local-remote")]),
        account: stored,
      });
      expect(calls.map(({ method }) => method)).toEqual(["PROPFIND"]);
      expect(output.done).toEqual([]);
      expect(output.remote.tasks?.delete).toBeUndefined();
      const retry = readState(output.state).calendars[0]?.state;
      expect(retry?.syncToken).toBeUndefined();
      expect(retry?.ctag).toBeUndefined();
      expect(retry?.items["/cal/tasks/remote-1.ics"]?.etag).toBe("");
    }
  );

  test("a project moved out of the account deletes its tasks and drops the calendar", async () => {
    const stored = {
      ...account(),
      state: {
        calendars: [
          {
            projectId: "work",
            name: "Chores",
            identities: {
              version: 1,
              bindings: [{ href: "/cal/tasks/remote-1.ics", uid: "remote-1", id: "local-remote" }],
            },
            state: {
              ...newSyncState("/cal/tasks/"),
              items: {
                "/cal/tasks/remote-1.ics": { etag: '"e1"', taskId: "remote-1", ics: VTODO },
              },
            },
          },
        ],
      },
    };
    const { calls, fetcher } = davServer([
      on("DELETE", "/cal/tasks/remote-1.ics", () => new Response(null, { status: 204 })),
    ]);
    const moved = {
      ...snapshot(),
      projects: snapshot().projects.map((p) => ({ ...p, account: undefined })),
    };
    const output = await runCalendar(fetcher, {
      ...input([outgoing(null, "local-remote")]),
      account: stored,
      snapshot: moved,
    });
    expect(calls.map((call) => call.method)).toEqual(["DELETE"]);
    expect(calls[0]?.headers.get("if-match")).toBe('"e1"');
    expect((output.state as CaldavState).calendars).toEqual([]);
  });

  test("discovers task calendars from the principal", async () => {
    const principal = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/</d:href>
      <d:propstat><d:prop><d:current-user-principal><d:href>/principals/sam/</d:href></d:current-user-principal></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
    const home = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/principals/sam/</d:href>
      <d:propstat><d:prop><c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
    const { calls, fetcher } = davServer([
      on("PROPFIND", "/remote.php/dav", () => multistatus(principal)),
      on("PROPFIND", "/principals/sam/", () => multistatus(home)),
      on("PROPFIND", "/cal/", () => multistatus(PROPS)),
    ]);
    const { home: found, calendars } = await discover(account().url, "sam", "pw", fetcher);
    expect(found).toBe("/cal/");
    expect(calendars.map((calendar) => [calendar.href, calendar.name])).toEqual([
      ["/cal/tasks/", "Chores"],
    ]);
    expect(calls.at(-1)?.headers.get("depth")).toBe("1");
  });

  for (const [field, href] of [
    ["d:current-user-principal", "https://calendar.example.net/principals/sam/"],
    ["c:calendar-home-set", "http://dav.example.com/cal/"],
    ["c:calendar-home-set", "https://dav.example.com:8443/cal/"],
  ] as const) {
    test(`rejects a ${field} on a different origin before discovery continues: ${href}`, async () => {
      const xml = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
        <d:response><d:href>/remote.php/dav</d:href><d:propstat><d:prop>
        <${field}><d:href>${href}</d:href></${field}></d:prop>
        <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
      const { calls, fetcher } = davServer([
        on("PROPFIND", "/remote.php/dav", () => multistatus(xml)),
      ]);
      await expect(discover(account().url, "sam", "fixture", fetcher)).rejects.toThrow(
        "configured server"
      );
      expect(calls.map(({ url }) => url)).toEqual([account().url]);
    });
  }

  test("a blocked request explains CORS and links to the docs", async () => {
    const fetcher = async () => {
      throw new TypeError("Failed to fetch");
    };
    const error = await discover(account().url, "sam", "pw", fetcher).catch((caught) => caught);
    expect(error).toMatchObject({ help: CORS_HELP });
    expect(String(error.message)).toContain("CORS");
  });

  test("wrong credentials sign the account out", async () => {
    const { fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => new Response("", { status: 401 })),
    ]);
    await expect(runCalendar(fetcher, input([]))).rejects.toMatchObject({
      status: "signedOut",
    });
  });

  describe("renaming and recolouring task lists", () => {
    const fresh = () => ({ ...newSyncState("/cal/tasks/"), syncToken: "t2", ctag: "c2" });

    /** The "work" project as `project` has it, mapped to a calendar last synced as `synced`. */
    function edited(
      synced: { name: string; color?: string },
      project: { name: string; color: string }
    ) {
      const work = {
        ...createProject({ ...project, order: 1 }, "work", 1),
        account: "c1",
      };
      return {
        ...input([]),
        account: {
          ...account(),
          state: { calendars: [{ projectId: "work", ...synced, state: fresh() }] },
        },
        snapshot: { ...emptySnapshot(), projects: [createInbox("inbox", 1), work] },
      };
    }

    const check = () => on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS));
    const applied = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/cal/tasks/</d:href>
      <d:propstat><d:prop><d:displayname/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
      </d:response></d:multistatus>`;

    test("a renamed and recoloured project changes its calendar", async () => {
      const { calls, fetcher } = davServer([
        on("PROPPATCH", "/cal/tasks/", () => multistatus(applied)),
        check(),
      ]);
      const output = await runCalendar(
        fetcher,
        edited({ name: "Chores", color: "grey" }, { name: "Home & Garden", color: "blue" })
      );
      const patch = calls.find((call) => call.method === "PROPPATCH");
      expect(patch?.body).toContain("<d:displayname>Home &amp; Garden</d:displayname>");
      expect(patch?.body).toContain("#4073FFFF");
      const [calendar] = readState(output.state).calendars;
      expect([calendar?.name, calendar?.color]).toEqual(["Home & Garden", "blue"]);
      expect(output.warnings).toEqual([]);
    });

    test("only what changed is sent, and nothing when nothing did", async () => {
      const { calls, fetcher } = davServer([
        on("PROPPATCH", "/cal/tasks/", () => multistatus(applied)),
        check(),
      ]);
      await runCalendar(
        fetcher,
        edited({ name: "Chores", color: "grey" }, { name: "Chores", color: "red" })
      );
      const patch = calls.find((call) => call.method === "PROPPATCH");
      expect(patch?.body).not.toContain("displayname");
      expect(patch?.body).toContain("#DB4035FF");

      const quiet = davServer([check()]);
      await runCalendar(
        quiet.fetcher,
        edited({ name: "Chores", color: "red" }, { name: "Chores", color: "red" })
      );
      expect(quiet.calls.some((call) => call.method === "PROPPATCH")).toBe(false);
    });

    test("a picked calendar keeps its colour; the project's colour becomes the start", async () => {
      const { calls, fetcher } = davServer([check()]);
      const output = await runCalendar(
        fetcher,
        edited({ name: "Chores" }, { name: "Chores", color: "teal" })
      );
      expect(calls.some((call) => call.method === "PROPPATCH")).toBe(false);
      expect(readState(output.state).calendars[0]?.color).toBe("teal");
    });

    test("a refused property stays changed on the device and says so once", async () => {
      const refused = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/cal/tasks/</d:href>
        <d:propstat><d:prop><d:displayname/></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat>
        </d:response></d:multistatus>`;
      const { fetcher } = davServer([
        on("PROPPATCH", "/cal/tasks/", () => multistatus(refused)),
        check(),
      ]);
      const output = await runCalendar(
        fetcher,
        edited({ name: "Chores", color: "grey" }, { name: "Errands", color: "grey" })
      );
      expect(output.warnings.join(" ")).toContain(
        "The server kept the old name or colour of the task list for Errands (displayname)"
      );
      expect(readState(output.state).calendars[0]?.name).toBe("Errands");
    });

    test("a server error keeps the change for the next run", async () => {
      const { fetcher } = davServer([
        on("PROPPATCH", "/cal/tasks/", () => new Response("down", { status: 503 })),
        check(),
      ]);
      const output = await runCalendar(
        fetcher,
        edited({ name: "Chores", color: "grey" }, { name: "Errands", color: "grey" })
      );
      expect(output.warnings.join(" ")).toContain("It is tried again at the next sync.");
      expect(readState(output.state).calendars[0]?.name).toBe("Chores");
    });
  });

  describe("making task lists", () => {
    const EMPTY = `<d:multistatus xmlns:d="DAV:"><d:sync-token>t1</d:sync-token></d:multistatus>`;
    const NEW_PROPS = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:response><d:href>/cal/home/</d:href><d:propstat><d:prop>
        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
        <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
        <d:sync-token>t1</d:sync-token>
      </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    </d:multistatus>`;

    /** An account with no calendars, and a project "home" that joined it ("work" is local). */
    function joined(home?: string): RunInput {
      const project = {
        ...createProject({ name: "Home & Garden", color: "blue", order: 2 }, "home", 1),
        account: "c1",
      };
      const task = createTask(
        { projectId: "home", title: "Rake leaves", notes: "", due: null, order: 0 },
        "rake",
        NOW
      );
      return {
        ...input([outgoing(task)], [task]),
        account: { ...account(), state: home ? { home, calendars: [] } : { calendars: [] } },
        snapshot: {
          ...snapshot([task]),
          projects: [
            ...snapshot().projects.map((row) => ({ ...row, account: undefined })),
            project,
          ],
        },
      };
    }

    const lists = () => [
      on("PROPFIND", "/cal/home/", () => multistatus(NEW_PROPS)),
      on("REPORT", "/cal/home/", () => multistatus(EMPTY), "sync-collection"),
      createRemoteTask,
    ];

    test("a project that joins the account gets a calendar and its tasks go up", async () => {
      const { calls, fetcher } = davServer([
        on("MKCALENDAR", "/cal/home/", () => new Response(null, { status: 201 })),
        ...lists(),
      ]);
      const output = await runCalendar(fetcher, joined("/cal/"));

      const made = calls.find((call) => call.method === "MKCALENDAR");
      expect(made?.url).toBe("https://dav.example.com/cal/home/");
      expect(made?.body).toContain("<d:displayname>Home &amp; Garden</d:displayname>");
      expect(made?.body).toContain('<c:comp name="VTODO"/>');
      expect(made?.body).toContain("#4073FFFF");
      expect(calls.find((call) => call.method === "PUT")?.body).toContain("SUMMARY:Rake leaves");
      const state = output.state as CaldavState;
      expect(state.home).toBe("/cal/");
      expect(state.calendars.map((calendar) => [calendar.projectId, calendar.state.href])).toEqual([
        ["home", "/cal/home/"],
      ]);
      expect(output.done).toContain(syncKey("c1", "tasks", "rake"));
    });

    test("a missing home stops calendar creation before any request", async () => {
      const { calls, fetcher } = davServer([]);
      await expect(runCalendar(fetcher, joined())).rejects.toThrow("calendar home is missing");
      expect(calls).toEqual([]);
    });

    test("an existing task calendar at that href is used again", async () => {
      const { calls, fetcher } = davServer([
        on("MKCALENDAR", "/cal/home/", () => new Response(null, { status: 405 })),
        ...lists(),
      ]);
      const output = await runCalendar(fetcher, joined("/cal/"));
      expect(calls.some((call) => call.method === "PUT")).toBe(true);
      expect(readState(output.state).calendars.map((calendar) => calendar.projectId)).toContain(
        "home"
      );
    });

    test("a refused calendar keeps the project's tasks waiting and says why", async () => {
      const refused = `<d:error xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><c:calendar-collection-location-ok/></d:error>`;
      const { calls, fetcher } = davServer([
        on("MKCALENDAR", "/cal/home/", () => new Response(refused, { status: 403 })),
      ]);
      const output = await runCalendar(fetcher, joined("/cal/"));
      expect(calls.some((call) => call.method === "PUT")).toBe(false);
      expect(output.done).not.toContain(syncKey("c1", "tasks", "rake"));
      expect(output.warnings.join(" ")).toContain(
        "Home & Garden could not be made on the server (403, calendar-collection-location-ok)"
      );
      expect(readState(output.state).calendars).toEqual([]);
    });

    test("lists only the task calendars an account does not sync yet", () => {
      const found = [
        { href: "https://dav.example.com/cal/tasks/", name: "Chores", readOnly: false },
        { href: "/cal/errands/", name: "Errands", readOnly: false },
      ];
      expect(unsynced(found, account().state).map((calendar) => calendar.name)).toEqual([
        "Errands",
      ]);
    });
  });
});

describe("CalDAV reminder ownership", () => {
  const href = "/cal/tasks/remote-1.ics";
  const uid = "remote-1";
  const display = (minutes: number, description: string) =>
    [
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `TRIGGER;RELATED=END:-PT${minutes}M`,
      `DESCRIPTION:${description}`,
      "END:VALARM",
      "",
    ].join("\r\n");
  const opaque =
    "BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER;RELATED=END:-PT3M\r\nX-KEEP:original\r\nEND:VALARM\r\n";
  const alarms = display(15, "Desk") + display(15, "Other client") + opaque;
  const calendar = (children: string) =>
    VTODO.replace("END:VTODO", `DUE:20261215T120000Z\r\n${children}END:VTODO`);
  const original = calendar(alarms);
  // Calendar data is XML text. Escape CR so the parser preserves the original CRLF lines.
  const xml = (ics: string) => ics.replaceAll("\r", "&#13;");
  const localReminders: Task["reminders"] = [
    { kind: "beforeDue", minutes: 15 },
    { kind: "beforeDue", minutes: 47 },
    { kind: "overdue" },
  ];

  async function copy() {
    const { fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(MULTIGET.replace(VTODO, xml(original))),
        "calendar-multiget"
      ),
    ]);
    const result = await runCalendar(fetcher, input([]));
    const pulled = result.remote.tasks?.put?.[0];
    if (!pulled) throw new Error("Missing calendar task");
    const task: Task = {
      ...pulled,
      updatedAt: NOW,
      reminders: localReminders,
      reminderMode: "nonstop",
    };
    return {
      ...input([outgoing(task)], [task]),
      account: { ...account(), state: JSON.parse(JSON.stringify(result.state)) },
    };
  }

  const imported = { kind: "beforeDue", minutes: 15 } as const;

  function delivery(task: Task, source: Account) {
    return calendarDelivery([task], snapshot().projects, [source])[0];
  }

  for (const reminderMode of ["once", "fiveTimes", "nonstop"] as const) {
    test(`reopened calendar rings once per distinct trigger and keeps ${reminderMode} mode`, async () => {
      const initial = await copy();
      const task: Task = {
        ...initial.snapshot.tasks[0],
        due: { date: "2026-12-15", time: "12:00:00" },
        reminders: [],
        reminderMode,
      };
      const ringing = delivery(task, initial.account);
      expect(ringing.reminders).toEqual([imported]);
      expect(task.reminders).toEqual([]);
      expect(dueAlarms([ringing], [], "2026-12-15T11:44:59", "2026-12-15T11:45:00")).toMatchObject([
        { taskId: task.id, mode: reminderMode, at: "2026-12-15T11:45:00" },
      ]);
      expect(dueAlarms([task], [], "2026-12-15T11:44:59", "2026-12-15T11:45:00")).toEqual([]);
    });
  }

  test("a missing cache stays quiet until sync inspects the unchanged observed resource", async () => {
    const initial = await copy();
    const [stored] = readState(initial.account.state).calendars;
    const task = { ...initial.snapshot.tasks[0], reminders: [] };
    delete stored.alarms;
    expect(delivery(task, initial.account)).toBe(task);
    const { calls, fetcher } = davServer([on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS))]);
    const output = await runCalendar(fetcher, {
      ...initial,
      changes: [],
      snapshot: snapshot([task]),
    });
    expect(calls.map((call) => call.method)).toEqual(["PROPFIND"]);
    expect(delivery(task, { ...initial.account, state: output.state }).reminders).toEqual([
      imported,
    ]);
    expect(delivery(task, initial.account)).toBe(task);
  });

  test("an account-only refresh survives reopening without writing imported alarms into tasks", async () => {
    const initial = await copy();
    const [stored] = readState(initial.account.state).calendars;
    delete stored.alarms;
    const task = { ...initial.snapshot.tasks[0], reminders: [] };
    const store = new MemoryStore();
    await store.write(
      { projects: { put: initial.snapshot.projects }, tasks: { put: [task] } },
      {
        accounts: { put: [initial.account] },
        secrets: { put: [{ id: initial.account.id, secret: "app-password" }] },
      }
    );
    const workspace = await Workspace.open(store);
    const { fetcher } = davServer([on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS))]);
    const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
    expect(delivery(task, sync.getState().accounts[0])).toBe(task);
    await sync.run(initial.account.id, true);
    expect(sync.getState().status[initial.account.id]?.status).toBe("synced");
    const persisted = await store.loadDevice();
    expect(persisted.outbox).toEqual([]);
    expect((await store.load()).tasks).toEqual([task]);
    const reopened = await Workspace.open(store);
    const known = reopened.getState();
    expect(calendarDelivery(known.tasks, known.projects, persisted.accounts)[0].reminders).toEqual([
      imported,
    ]);
  });

  test("an unchanged sync repairs a stale entry beside a valid reminder", async () => {
    const initial = await copy();
    const [stored] = readState(initial.account.state).calendars;
    const task = { ...initial.snapshot.tasks[0], reminders: [] };
    const other = { ...task, id: "another" };
    const otherHref = "/cal/tasks/another.ics";
    const item = stored.state.items[href];
    stored.state.items[otherHref] = {
      ...item,
      taskId: other.id,
      ics: item.ics.replace(uid, other.id),
    };
    stored.identities?.bindings.push({ href: otherHref, id: other.id, uid: other.id });
    stored.alarms = [
      { href, etag: '"old"', taskId: uid, reminders: [{ kind: "atDue" }] },
      { href: otherHref, etag: item.etag, taskId: other.id, reminders: [imported] },
    ];
    expect(delivery(task, initial.account)).toBe(task);
    expect(delivery(other, initial.account).reminders).toEqual([imported]);
    const { fetcher } = davServer([on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS))]);
    const output = await runCalendar(fetcher, {
      ...initial,
      changes: [],
      snapshot: snapshot([task, other]),
    });
    const refreshed = { ...initial.account, state: output.state };
    expect(delivery(task, refreshed).reminders).toEqual([imported]);
    expect(delivery(other, refreshed).reminders).toEqual([imported]);
  });

  test("a mismatched alarm cache is rebuilt from the stored resource, never rebound by href", async () => {
    const initial = await copy();
    const [stored] = readState(initial.account.state).calendars;
    stored.alarms = [{ href, etag: '"old"', taskId: "unrelated", reminders: [{ kind: "atDue" }] }];
    const task = { ...initial.snapshot.tasks[0], reminders: [] };
    expect(delivery(task, initial.account)).toBe(task);
    const { fetcher } = davServer([on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS))]);
    const output = await runCalendar(fetcher, {
      ...initial,
      changes: [],
      snapshot: snapshot([task]),
    });
    expect(delivery(task, { ...initial.account, state: output.state }).reminders).toEqual([
      imported,
    ]);
  });

  test("an unbound calendar alarm cannot target a task by its raw UID", async () => {
    const initial = await copy();
    const [stored] = readState(initial.account.state).calendars;
    const task = { ...initial.snapshot.tasks[0], reminders: [] };
    delete stored.identities;
    const matchingWireUid = { ...task, id: uid };
    expect(delivery(matchingWireUid, initial.account)).toBe(matchingWireUid);
  });

  test("a held duplicate UID cannot add a calendar alarm to a private task", async () => {
    const initial = await copy();
    const task = { ...initial.snapshot.tasks[0], reminders: [{ kind: "atDue" } as const] };
    const state = { ...readState(initial.account.state), ambiguous: [uid] };
    expect(delivery(task, { ...initial.account, state })).toBe(task);
    expect(delivery(task, initial.account).reminders).toEqual([imported, ...task.reminders]);
  });

  test("other accounts, other projects and missing resource metadata cannot inherit alarms", async () => {
    const initial = await copy();
    const task = { ...initial.snapshot.tasks[0], reminders: [] };
    expect(delivery(task, { ...initial.account, kind: "etesync" })).toBe(task);
    expect(delivery(task, { ...initial.account, id: "other" })).toBe(task);
    const moved = { ...task, projectId: "inbox" };
    expect(delivery(moved, initial.account)).toBe(moved);
    const [stored] = readState(initial.account.state).calendars;
    stored.state.items[href].etag = '"e2"';
    expect(delivery(task, initial.account)).toBe(task);
    delete stored.state.items[href];
    expect(delivery(task, initial.account)).toBe(task);
  });

  test("a pull refreshes a changed alarm without a local upload", async () => {
    const initial = await copy();
    const task = { ...initial.snapshot.tasks[0], reminders: [] };
    const changed = calendar(display(30, "Changed"));
    const { fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS.replace("t2", "t3"))),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(REPORT.replace("t2", "t3").replace("e1", "e2")),
        "sync-collection"
      ),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(MULTIGET.replace("e1", "e2").replace(VTODO, xml(changed))),
        "calendar-multiget"
      ),
    ]);
    const output = await runCalendar(fetcher, {
      ...initial,
      changes: [],
      snapshot: snapshot([task]),
    });
    expect(delivery(task, { ...initial.account, state: output.state }).reminders).toEqual([
      { kind: "beforeDue", minutes: 30 },
    ]);
  });

  test("server alarm removal preserves an equal private trigger and the local sound mode", async () => {
    const initial = await copy();
    const privateEdit = initial.snapshot.tasks[0];
    const withoutEdit = { ...privateEdit, reminders: [] };
    expect(delivery(withoutEdit, initial.account).reminders).toEqual([imported]);
    expect(delivery(privateEdit, initial.account)).toBe(privateEdit);
    const newer = calendar(opaque).replace("20261201T100000Z", "20261210T100000Z");
    const { calls, fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS.replace("t2", "t3"))),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(REPORT.replace("t2", "t3").replace("e1", "e2")),
        "sync-collection"
      ),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(MULTIGET.replace("e1", "e2").replace(VTODO, xml(newer))),
        "calendar-multiget"
      ),
    ]);
    const output = await runCalendar(fetcher, initial);
    expect(output.remote.tasks?.put?.[0]).toMatchObject({
      reminders: localReminders,
      reminderMode: "nonstop",
    });
    expect(calls.some(({ method }) => method === "PUT")).toBe(false);
    expect(readState(output.state).calendars[0].state.items[href].ics).toBe(newer);
    const refreshed = { ...initial.account, state: output.state };
    expect(delivery(withoutEdit, refreshed)).toBe(withoutEdit);
    expect(delivery(privateEdit, refreshed).reminders).toEqual(localReminders);
  });

  test("a conditional retry keeps the other app's newer alarm and only exports the edited trigger", async () => {
    const initial = await copy();
    const atDue = { kind: "atDue" } as const;
    const task = { ...initial.snapshot.tasks[0], reminders: [...localReminders, atDue] };
    const pending = outgoing(task);
    pending.entry.reminderEdits = [atDue];
    const remote = display(30, "Changed on server") + opaque;
    const newer = calendar(remote).replace("20261201T100000Z", "20261210T100000Z");
    const { fetcher, calls } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("PUT", href, ({ headers }) =>
        headers.get("if-match") === '"e1"'
          ? new Response(null, { status: 412 })
          : new Response(null, { status: 204, headers: { etag: '"e3"' } })
      ),
      on("GET", href, () => new Response(newer, { headers: { etag: '"e2"' } })),
    ]);
    const output = await runCalendar(fetcher, {
      ...initial,
      changes: [pending],
      snapshot: snapshot([task]),
    });
    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.headers.get("if-match"))).toEqual(['"e1"', '"e2"']);
    const body = puts[1].body;
    expect(body).toContain(remote);
    expect(body).toContain("X-TASKIES-REMINDER:DUE");
    expect(body).not.toContain("-PT47M");
    expect(body).not.toContain("-PT15M");
    expect(output.done).toEqual([pending.entry.id]);
    expect(readState(output.state).calendars[0].state.items[href].ics).toBe(body);
  });

  test("removing and restoring a due time cannot publish existing private reminders", async () => {
    const initial = await copy();
    const [task] = initial.snapshot.tasks;
    const allDay = { ...task, due: { date: "2026-12-15", time: null } };
    const pending = reminderEdits([], task, allDay);
    expect(reminderEdits(pending, allDay, task)).toEqual([]);
  });

  test("an outbox entry without explicit trigger edits never writes a VALARM", async () => {
    const initial = await copy();
    const { calls, fetcher } = davServer([on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS))]);
    const output = await runCalendar(fetcher, initial);
    expect(calls.map(({ method }) => method)).toEqual(["PROPFIND"]);
    expect(output.done).toEqual([initial.changes[0].entry.id]);
    expect(readState(output.state).calendars[0].state.items[href].ics).toBe(original);
  });

  for (const duringPush of [false, true]) {
    test(`server alarm-only update keeps unrelated title edit (duringPush=${duringPush})`, async () => {
      const initial = await copy();
      const task = { ...initial.snapshot.tasks[0], title: "Reschedule plumber" };
      const expected = display(30, "Changed on server") + opaque;
      const changed = calendar(expected).replace("20261201T100000Z", "20261210T100000Z");
      const { calls, fetcher } = davServer([
        on("PROPFIND", "/cal/tasks/", () =>
          multistatus(duringPush ? PROPS : PROPS.replace("t2", "t3"))
        ),
        on(
          "REPORT",
          "/cal/tasks/",
          () => multistatus(REPORT.replace("t2", "t3").replace("e1", "e2")),
          "sync-collection"
        ),
        on(
          "REPORT",
          "/cal/tasks/",
          () => multistatus(MULTIGET.replace("e1", "e2").replace(VTODO, xml(changed))),
          "calendar-multiget"
        ),
        on("PUT", href, ({ headers }) =>
          headers.get("if-match") === '"e1"'
            ? new Response(null, { status: 412 })
            : new Response(null, { status: 204, headers: { etag: '"e3"' } })
        ),
        on("GET", href, () => new Response(changed, { headers: { etag: '"e2"' } })),
      ]);
      const output = await runCalendar(fetcher, {
        ...initial,
        changes: [outgoing(task)],
        snapshot: snapshot([task]),
      });
      const latest = readState(output.state).calendars[0].state.items[href];
      const accepted = calls.find(
        (call) => call.method === "PUT" && call.headers.get("if-match") === '"e2"'
      );
      expect({
        title: output.remote.tasks?.put?.[0]?.title ?? task.title,
        done: output.done.length,
        keptServerAlarms: latest.ics.includes(expected),
        conditionalWrite: !!accepted,
      }).toEqual({ title: task.title, done: 1, keptServerAlarms: true, conditionalWrite: true });
      expect(accepted?.body).toContain("SUMMARY:Reschedule plumber");
      expect(accepted?.body).toContain(expected);
      expect(delivery(task, { ...initial.account, state: output.state }).reminders).toEqual([
        { kind: "beforeDue", minutes: 30 },
        ...(localReminders ?? []),
      ]);
      expect(task.reminders).toEqual(localReminders);
    });
  }

  for (const conflict of [false, true]) {
    test(
      conflict
        ? "a title edit keeps a concurrent server alarm change on a conditional retry"
        : "a title edit preserves duplicate and opaque alarms byte for byte",
      async () => {
        const initial = await copy();
        const task = { ...initial.snapshot.tasks[0], title: "New title" };
        const expected = conflict ? display(30, "Changed on server") + opaque : alarms;
        const { calls, fetcher } = davServer([
          on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
          on("PUT", href, ({ headers }) =>
            conflict && headers.get("if-match") === '"e1"'
              ? new Response(null, { status: 412 })
              : new Response(null, { status: 204, headers: { etag: '"e3"' } })
          ),
          on("GET", href, () => new Response(calendar(expected), { headers: { etag: '"e2"' } })),
        ]);
        const output = await runCalendar(fetcher, {
          ...initial,
          changes: [outgoing(task)],
          snapshot: snapshot([task]),
        });
        const puts = calls.filter(({ method }) => method === "PUT");
        expect(puts.map((call) => call.headers.get("if-match"))).toEqual(
          conflict ? ['"e1"', '"e2"'] : ['"e1"']
        );
        const body = puts.at(-1)?.body ?? "";
        expect(body).toContain("SUMMARY:New title");
        expect(body.slice(body.indexOf("BEGIN:VALARM"), body.indexOf("END:VTODO"))).toBe(expected);
        expect(body).not.toContain("47M");
        expect(readState(output.state).calendars[0].state.items[href]).toMatchObject({
          ics: body,
          etag: '"e3"',
        });
        expect(output.done).toEqual([initial.changes[0].entry.id]);
      }
    );
  }
});
describe("CalDAV moves between two calendars", () => {
  const source = "/cal/tasks/remote-1.ics";
  const home = "/cal/home/";
  const original = VTODO.replace("END:VTODO", "X-KEEP:opaque\r\nEND:VTODO");
  function lists(reverse = false, fresh = false) {
    const stored = account();
    const calendars = readState(stored.state).calendars;
    const first = calendars[0].state;
    const second = newSyncState(home);
    if (!fresh) {
      first.syncToken = second.syncToken = "t2";
      first.items[source] = { taskId: "remote-1", etag: '"e1"', ics: original };
    }
    calendars.push({ name: "Home", projectId: "home", state: second });
    if (reverse) calendars.reverse();
    return stored;
  }

  async function fixture(reverse: boolean, fault = "") {
    const stored = lists(reverse);
    const id = reverse ? "workspace-1" : "remote-1";
    const from = readState(stored.state).calendars.find((c) => c.projectId === "work");
    if (!from) throw new Error("Missing source");
    from.identities = { version: 1, bindings: [{ href: source, id, uid: "remote-1" }] };
    const moved = { ...local(), id, projectId: "home", title: "Changed during move" };
    const delayed = fault === "delayed listing";
    const resource =
      delayed || fault === "alarm loss"
        ? original.replace(
            "END:VTODO",
            [
              "DUE:20261215T120000Z",
              "BEGIN:VALARM",
              "ACTION:DISPLAY",
              "TRIGGER;RELATED=END:-PT13M",
              "DESCRIPTION:Desk",
              "END:VALARM",
              "END:VTODO",
            ].join("\r\n")
          )
        : original;
    if (resource !== original) {
      const from = readState(stored.state).calendars.find((c) => c.projectId === "work");
      if (!from) throw new Error("Missing source");
      from.state.items[source].ics = resource;
      moved.due = { date: "2026-12-15", time: "12:00:00" };
      moved.reminders = [{ kind: "atDue" }];
    }
    const before = snapshot([moved]);
    before.projects.push({
      ...createProject({ name: "Home", order: 2 }, "home", 1),
      account: stored.id,
    });
    const store = new MemoryStore();
    await store.write(
      { projects: { put: before.projects }, tasks: { put: before.tasks } },
      {
        accounts: { put: [stored] },
        secrets: { put: [{ id: stored.id, secret: "fixture" }] },
        outbox: { put: [{ ...outgoing(moved).entry, sourceList: "work" }] },
      }
    );
    let destination: { path: string; body: string; etag: string } | undefined;
    let sourceBody = resource;
    let verified = 0;
    let removed = false;
    let message: string | undefined;
    const homeReply = (body: string) =>
      multistatus(body.replace("t2", destination && !delayed ? "h3" : "t2"));
    const upload: Route = ({ url, method, body, headers }) => {
      const path = new URL(url).pathname;
      if (!path.startsWith(home)) return;
      if (method === "DELETE" && destination?.path === path) {
        if (headers.get("if-match") !== destination.etag)
          return new Response(null, { status: 412 });
        destination = undefined;
        return new Response(null, { status: 204 });
      }
      if (method !== "PUT") return;
      if (fault === "refused") return new Response(null, { status: 403 });
      if (fault === "interrupted") throw new Error("offline");
      if (
        fault === "occupied" ||
        (destination && (path !== destination.path || headers.get("if-match") !== destination.etag))
      )
        return new Response(null, { status: 412 });
      const etag = destination ? '"h2"' : '"h1"';
      let stored = body ?? "";
      if (fault.startsWith("rewrite"))
        stored = stored
          .replace(/^PRODID:.+$/m, "PRODID:-//Provider//EN")
          .replace(/(UID:[^\r\n]+\r\n)([^\r\n]+\r\n)/, "$2$1")
          .replace("Changed during move", "Changed dur\r\n ing move");
      if (fault === "alarm loss") stored = stored.replace("PT13M", "PT14M");
      if (fault === "duplicate")
        stored = stored.replace("X-KEEP:opaque", "X-KEEP:opaque\r\nX-KEEP:opaque");
      if (fault === "opaque loss") stored = stored.replace("X-KEEP:opaque\r\n", "");
      destination = { path, body: stored, etag };
      if (fault === "lost put" || fault === "rewrite lost") throw new Error("lost response");
      return new Response(null, { status: 201, headers: { etag } });
    };
    const readCopy: Route = ({ url, method }) => {
      if (method !== "GET" || !destination || destination.path !== new URL(url).pathname) return;
      const body =
        fault === "other body"
          ? destination.body.replace("Changed during move", "Another task")
          : destination.body;
      const etag = fault === "new tag" && ++verified > 1 ? '"new"' : destination.etag;
      return new Response(body, { headers: { etag: fault === "weak" ? 'W/"h1"' : etag } });
    };
    const xml = (body: string) => body.replaceAll("\r", "&#13;");
    const { calls, fetcher } = davServer([
      on("PUT", source, ({ headers, body }) => {
        if (headers.get("if-match") !== '"e1"') return new Response(null, { status: 412 });
        sourceBody = body ?? "";
        return new Response(null, { status: 204, headers: { etag: '"e2"' } });
      }),
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on("PROPFIND", home, () => homeReply(PROPS.replace("/cal/tasks/", home))),
      on(
        "REPORT",
        "/cal/tasks/",
        () =>
          multistatus(
            removed
              ? '<d:multistatus xmlns:d="DAV:"><d:sync-token>t2</d:sync-token></d:multistatus>'
              : REPORT
          ),
        "sync-collection"
      ),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(MULTIGET.replace(VTODO, xml(resource))),
        "calendar-multiget"
      ),
      on(
        "REPORT",
        home,
        () => homeReply(REPORT.replace(source, destination?.path ?? "").replace('"e1"', '"h1"')),
        "sync-collection"
      ),
      on(
        "REPORT",
        home,
        () =>
          multistatus(
            MULTIGET.replace(source, destination?.path ?? "")
              .replace('"e1"', '"h1"')
              .replace(VTODO, xml(destination?.body ?? ""))
          ),
        "calendar-multiget"
      ),
      on("GET", source, () =>
        removed
          ? new Response(null, { status: 404 })
          : new Response(sourceBody, {
              headers: { etag: fault === "new source" ? '"e2"' : '"e1"' },
            })
      ),
      on("DELETE", source, () => {
        if (fault === "changed source") return new Response(null, { status: 412 });
        removed = true;
        if (fault === "lost delete") throw new Error("lost response");
        return new Response(null, { status: 204 });
      }),
      upload,
      readCopy,
    ]);
    async function run() {
      const workspace = await Workspace.open(store);
      let reads = 0;
      const transport = async (url: string, init?: RequestInit) => {
        const response = await fetcher(url, init);
        if (
          fault === "local edit" &&
          init?.method === "GET" &&
          destination?.path === new URL(url).pathname &&
          ++reads === 2
        ) {
          await workspace.updateTask(moved.id, { title: "Newer local edit" });
        }
        return response;
      };
      const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(transport) });
      await sync.run(stored.id, true);
      message = sync.getState().status[stored.id]?.message;
      return (await store.loadDevice()).outbox;
    }
    return {
      run,
      calls,
      fetcher,
      before,
      store,
      message: () => message,
      title: async () => (await store.load()).tasks[0].title,
      removed: () => removed,
      destination: () => destination,
      sourceBody: () => sourceBody,
      async change(action: string) {
        const workspace = await Workspace.open(store);
        await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
        if (action === "delete") await workspace.deleteTask(moved.id);
        else if (action === "back") await workspace.moveTask(moved.id, { projectId: "work" });
        else await workspace.updateTask(moved.id, { title: "After interruption" });
      },
      repair: (next = "") => {
        fault = next;
      },
    };
  }

  for (const reverse of [false, true]) {
    test(`confirms the destination first in either list order (reverse=${reverse})`, async () => {
      const server = await fixture(reverse);
      const outbox = await server.run();
      const writes = server.calls.filter(({ method }) => ["PUT", "DELETE"].includes(method));
      expect(writes.map(({ method }) => method)).toEqual(["PUT", "DELETE"]);
      expect(writes[0].headers.get("if-none-match")).toBe("*");
      expect(writes[1].headers.get("if-match")).toBe('"e1"');
      expect(server.destination()?.body).toContain("X-KEEP:opaque");
      expect(outbox).toEqual([]);
      const read = await runCalendar(server.fetcher, {
        ...input([]),
        account: lists(false, true),
        snapshot: { ...server.before, tasks: [] },
      });
      expect(read.remote.tasks?.put).toMatchObject([
        { projectId: "home", title: "Changed during move" },
      ]);
      const id = read.remote.tasks?.put?.[0]?.id;
      expect(id).toEqual(expect.any(String));
      expect(id).not.toBe("remote-1");
      expect(
        readState(read.state).calendars.find(({ projectId }) => projectId === "home")?.identities
          ?.bindings
      ).toContainEqual(expect.objectContaining({ id, uid: "remote-1" }));
    });
  }

  for (const fault of ["refused", "lost put"])
    for (const action of ["edit", "back", "delete"]) {
      test(`replans a pending move on ${action} after ${fault}`, async () => {
        const server = await fixture(false, fault);
        expect(await server.run()).toHaveLength(1);
        const provisional = server.destination();
        await server.change(action);
        server.repair();
        expect(await server.run()).toEqual([]);
        expect(server.removed()).toBe(action !== "back");
        if (action === "edit") {
          expect(server.destination()?.body).toContain("SUMMARY:After interruption");
          expect(server.destination()?.body).toContain("X-KEEP:opaque");
          if (provisional) expect(server.destination()?.path).toBe(provisional.path);
        } else expect(server.destination()).toBeUndefined();
        if (action === "back") expect(server.sourceBody()).toContain("Changed during move");
        const tasks = (await server.store.load()).tasks;
        expect(tasks).toHaveLength(action === "delete" ? 0 : 1);
        if (action !== "delete")
          expect(tasks[0].projectId).toBe(action === "back" ? "work" : "home");
        if (provisional) {
          const last = server.calls
            .filter(
              (c) =>
                new URL(c.url).pathname === provisional.path && ["PUT", "DELETE"].includes(c.method)
            )
            .at(-1);
          expect(last?.headers.get("if-match")).toBe(provisional.etag);
        }
      });
    }
  for (const fault of ["rewrite", "rewrite lost"]) {
    test(`accepts reordered, folded entries with a replacement PRODID after ${fault}`, async () => {
      const server = await fixture(true, fault);
      if (fault === "rewrite lost") {
        expect(await server.run()).toHaveLength(1);
        server.repair();
      }
      expect(await server.run()).toEqual([]);
      expect(server.removed()).toBe(true);
      const copy = server.destination();
      expect(copy?.body).toContain("PRODID:-//Provider//EN");
      const [account] = (await server.store.loadDevice()).accounts;
      expect(readState(account.state).calendars[0].state.items[copy?.path ?? ""]?.ics).toEqual(
        copy?.body
      );
    });
  }
  test("a lost replacement response resumes at the same destination", async () => {
    const server = await fixture(false, "lost put");
    expect(await server.run()).toHaveLength(1);
    await server.change("edit");
    expect(await server.run()).toHaveLength(1);
    expect(server.removed()).toBe(false);
    server.repair();
    expect(await server.run()).toEqual([]);
    expect(server.destination()?.body).toContain("SUMMARY:After interruption");
    expect(server.calls.filter((c) => c.method === "PUT")).toHaveLength(2);
  });

  for (const fault of ["new source", "other body"]) {
    test(`a cancellation leaves both endpoints alone on ${fault}`, async () => {
      const server = await fixture(false, "lost put");
      expect(await server.run()).toHaveLength(1);
      await server.change("back");
      server.repair(fault);
      expect(await server.run()).toHaveLength(1);
      expect(server.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    });
  }

  for (const action of ["edit", "delete"]) {
    test(`a lost original DELETE response followed by ${action} resumes from the verified destination`, async () => {
      const server = await fixture(false, "lost delete");
      expect(await server.run()).toHaveLength(1);
      expect(server.removed()).toBe(true);
      await server.change(action);
      server.repair();
      expect(await server.run()).toEqual([]);
      if (action === "edit")
        expect(server.destination()?.body).toContain("SUMMARY:After interruption");
      else expect(server.destination()).toBeUndefined();
    });
  }
  test("a verified move refreshes alarms before the destination listing advances", async () => {
    const server = await fixture(false, "delayed listing");
    expect(await server.run()).toEqual([]);
    expect(server.removed()).toBe(true);
    const { tasks, projects } = await server.store.load();
    const { accounts } = await server.store.loadDevice();
    const [from, to] = readState(accounts[0].state).calendars;
    expect(to.state.syncToken).toBe("t2");
    expect(tasks[0]).toMatchObject({
      id: "remote-1",
      projectId: "home",
      reminders: [{ kind: "atDue" }],
    });
    expect(calendarDelivery(tasks, projects, accounts)[0].reminders).toEqual([
      { kind: "beforeDue", minutes: 13 },
      { kind: "atDue" },
    ]);
    expect(from.alarms).toEqual([]);
  });

  test("a malformed move marker cannot excuse a duplicate UID after a lost PUT", async () => {
    const server = await fixture(false, "lost put");
    expect(await server.run()).toHaveLength(1);
    const [stored] = (await server.store.loadDevice()).accounts;
    const [move] = readState(stored.state).moves ?? [];
    if (!move) throw new Error("Missing persisted intent");
    move.version += 1;
    await server.store.write({}, { accounts: { put: [stored] } });
    expect(await server.run()).toHaveLength(1);
    expect(server.message()).toContain("same UID");
    expect(server.removed()).toBe(false);
  });

  test("an edit during final destination verification cancels source deletion", async () => {
    const server = await fixture(false, "local edit");
    expect(await server.run()).toHaveLength(1);
    expect(server.removed()).toBe(false);
    expect(await server.title()).toBe("Newer local edit");
    server.repair();
    expect(await server.run()).toEqual([]);
    expect(await server.title()).toBe("Newer local edit");
    expect(server.destination()?.body).toContain("SUMMARY:Newer local edit");
  });

  for (const fault of [
    "occupied",
    "weak",
    "other body",
    "opaque loss",
    "alarm loss",
    "new tag",
    "duplicate",
  ]) {
    test(`retains source and local task on ${fault} destination`, async () => {
      const server = await fixture(true, fault);
      expect(await server.run()).toHaveLength(1);
      expect(await server.run()).toHaveLength(1);
      expect(server.removed()).toBe(false);
      expect(await server.title()).toBe("Changed during move");
    });
  }

  for (const fault of ["refused", "interrupted", "lost put", "lost delete", "changed source"]) {
    test(`a move stays queued across a restart after ${fault}`, async () => {
      const server = await fixture(false, fault);
      expect(await server.run()).toHaveLength(1);
      expect(server.removed()).toBe(fault === "lost delete");
      if (["refused", "interrupted", "lost put"].includes(fault))
        expect(server.calls.some(({ method }) => method === "DELETE")).toBe(false);
      server.repair();
      expect(await server.run()).toEqual([]);
      expect(server.removed()).toBe(true);
      const puts = server.calls.filter(({ method }) => method === "PUT");
      expect(new Set(puts.map((call) => call.url)).size).toBe(1);
      if (fault.startsWith("lost")) expect(puts).toHaveLength(1);
    });
  }
});

describe("CalDAV account identities", () => {
  for (const scenario of ["sequential", "parallel"]) {
    test(`CalDAV keeps both account resources after reopening: ${scenario}`, async () => {
      const first = account();
      const second: Account = {
        ...account(),
        id: "c2",
        order: 1,
        url: "https://other.example.com/dav",
        state: {
          calendars: [{ projectId: "home", name: "Home", state: newSyncState("/cal/tasks/") }],
        },
      };
      const before = snapshot();
      before.projects.push({
        ...createProject({ name: "Home", order: 2 }, "home", 1),
        account: second.id,
      });
      const store = new MemoryStore();
      await store.write(
        { projects: { put: before.projects } },
        {
          accounts: { put: [first, second] },
          secrets: { put: [first, second].map(({ id }) => ({ id, secret: "fixture" })) },
        }
      );
      const { calls, fetcher } = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
        on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
        on(
          "REPORT",
          "/cal/tasks/",
          ({ url }) =>
            multistatus(
              url.startsWith("https://other.")
                ? MULTIGET.replace("Call the plumber", "Buy milk")
                : MULTIGET
            ),
          "calendar-multiget"
        ),
        on("DELETE", "/cal/tasks/remote-1.ics", () => new Response(null, { status: 204 })),
        on(
          "PUT",
          "/cal/tasks/remote-1.ics",
          () => new Response(null, { status: 204, headers: { etag: '"e2"' } })
        ),
      ]);
      const open = async () => {
        const workspace = await Workspace.open(store);
        const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
        return { workspace, sync };
      };
      const session = await open();
      if (scenario === "parallel") await session.sync.runAll(true);
      else {
        await session.sync.run(first.id, true);
        await session.sync.run(second.id, true);
      }
      const summary = async () =>
        (await store.load()).tasks.map(({ title, projectId }) => [projectId, title]).sort();
      const initial = await summary();
      const ids = (await store.load()).tasks.map((task) => task.id).sort();
      const warnings = Object.values(session.sync.getState().status)
        .map((s) => s.message)
        .filter(Boolean);
      const states = (await store.loadDevice()).accounts.map(
        (a) => readState(a.state).calendars[0].state
      );
      const { workspace, sync } = await open();
      await sync.runAll(true);
      const reopened = await summary();
      expect((await store.load()).tasks.map((task) => task.id).sort()).toEqual(ids);
      const home = workspace.getState().tasks.find((t) => t.projectId === "home");
      if (home) {
        await workspace.updateTask(home.id, { title: "Buy milk and eggs" });
        await sync.runAll(true);
      }
      const expected = [
        ["home", "Buy milk"],
        ["work", "Call the plumber"],
      ];
      expect({
        initial,
        warnings,
        reopened,
        ids: new Set(workspace.getState().tasks.map((t) => t.id)).size,
        tokens: states.map((s) => s.syncToken),
        reports: calls.filter((c) => c.body?.includes("sync-collection")).length,
        writes: calls
          .filter((c) => ["PUT", "DELETE"].includes(c.method))
          .map((c) => [
            c.method,
            c.url,
            c.body?.includes("UID:remote-1\r\n"),
            c.headers.get("if-match"),
          ]),
        queue: (await store.loadDevice()).outbox.length,
      }).toEqual({
        initial: expected,
        warnings: [],
        reopened: expected,
        ids: 2,
        tokens: ["t2", "t2"],
        reports: 2,
        writes: [["PUT", "https://other.example.com/cal/tasks/remote-1.ics", true, '"e1"']],
        queue: 0,
      });
      if (!home) throw new Error("Home task missing");
      await workspace.deleteTask(home.id);
      await sync.runAll(true);
      expect(
        calls
          .filter((call) => call.method === "DELETE")
          .map((call) => [call.url, call.headers.get("if-match")])
      ).toEqual([["https://other.example.com/cal/tasks/remote-1.ics", '"e2"']]);
      expect(await summary()).toEqual([["work", "Call the plumber"]]);
      expect((await store.loadDevice()).outbox).toEqual([]);
    });
  }
  for (const cached of [false, true])
    test(`an Inbox task with the wire UID keeps its reminders and identity (cached=${cached})`, async () => {
      const stored = account();
      const task = createTask(
        {
          title: "Private",
          projectId: "inbox",
          order: 1,
          due: null,
          reminders: [{ kind: "atDue" }],
          notes: "",
        },
        "remote-1",
        1
      );
      if (cached) {
        const state = readState(stored.state).calendars[0].state;
        state.syncToken = "t2";
        state.items["/cal/tasks/remote-1.ics"] = { etag: '"e1"', taskId: "remote-1", ics: VTODO };
      }
      const before = snapshot([task]);
      const store = new MemoryStore();
      await store.write(
        { projects: { put: before.projects }, tasks: { put: [task] } },
        { accounts: { put: [stored] }, secrets: { put: [{ id: stored.id, secret: "fixture" }] } }
      );
      const { fetcher } = davServer([
        on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
        on("REPORT", "/cal/tasks/", () => multistatus(REPORT), "sync-collection"),
        on("REPORT", "/cal/tasks/", () => multistatus(MULTIGET), "calendar-multiget"),
      ]);
      const workspace = await Workspace.open(store);
      const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
      await sync.run(stored.id, true);
      expect(workspace.task(task.id)).toEqual(task);
      expect(workspace.getState().tasks.find((t) => t.projectId === "work")).toMatchObject({
        title: "Call the plumber",
      });
    });
  function familyReport(body: string, later: boolean, arrived: boolean): string {
    const row = body.slice(body.indexOf("<d:response>"), body.indexOf("</d:response>") + 13);
    const child = row
      .replaceAll("remote-1", "child")
      .replace("SUMMARY:Call the plumber", "SUMMARY:Child\r\nRELATED-TO:remote-1");
    return body
      .replace(
        row,
        (arrived ? "" : child) + (later ? "" : row.replace("Call the plumber", "Buy milk"))
      )
      .replace("t2", arrived ? "t3" : "t2");
  }

  for (const mode of ["fresh", "later"])
    test(`a CalDAV child resolves its parent only within its own account and calendar (${mode})`, async () => {
      const first = account();
      const second: Account = {
        ...account(),
        id: "c2",
        order: 1,
        url: "https://other.example.com/dav",
        state: {
          calendars: [{ projectId: "home", name: "Home", state: newSyncState("/cal/tasks/") }],
        },
      };
      const before = snapshot();
      before.projects.push({
        ...createProject({ name: "Home", order: 2 }, "home", 1),
        account: second.id,
      });
      let later = mode === "later";
      let arrived = false;
      const store = new MemoryStore();
      await store.write(
        { projects: { put: before.projects }, tasks: { put: before.tasks } },
        {
          accounts: { put: [first, second] },
          secrets: { put: [first, second].map(({ id }) => ({ id, secret: "fixture" })) },
        }
      );
      const report =
        (body: string) =>
        ({ url }: Call) =>
          multistatus(url.startsWith("https://other.") ? familyReport(body, later, arrived) : body);
      const { fetcher, calls } = davServer([
        on(
          "PUT",
          "/cal/tasks/child.ics",
          () => new Response(null, { status: 204, headers: { etag: '"e3"' } })
        ),
        on("PROPFIND", "/cal/tasks/", () =>
          multistatus(PROPS.replace("t2", arrived ? "t3" : "t2"))
        ),
        on("REPORT", "/cal/tasks/", report(REPORT), "sync-collection"),
        on("REPORT", "/cal/tasks/", report(MULTIGET), "calendar-multiget"),
      ]);
      const workspace = await Workspace.open(store);
      const sync = await Sync.open(workspace, store, { caldav: new CaldavAdapter(fetcher) });
      await sync.run(first.id, true);
      await sync.run(second.id, true);
      if (later) {
        const child = workspace.snapshot().tasks.find((t) => t.title === "Child");
        if (!child) throw new Error("Missing child");
        expect(child.parentId).toBeNull();
        await workspace.updateTask(child.id, { notes: "pre-parent" });
        await sync.run(second.id, true);
        expect(calls.find((c) => c.method === "PUT")?.body).toContain("RELATED-TO:remote-1");
        later = false;
        arrived = true;
        await sync.run(second.id, true);
      }
      const tasks = (await store.load()).tasks;
      const child = tasks.find((t) => t.title === "Child");
      const parent = tasks.find((t) => t.id === child?.parentId);
      expect({ child: child?.projectId, parent: parent?.projectId, title: parent?.title }).toEqual({
        child: "home",
        parent: "home",
        title: "Buy milk",
      });

      if (!child) throw new Error("Missing child");
      await workspace.updateTask(child.id, { title: "Edited child" });
      await sync.runAll(true);
      const put = calls.filter((call) => call.method === "PUT").at(-1);
      expect(put?.body).toContain("UID:child");
      expect(put?.body).toContain("RELATED-TO:remote-1");
      expect((await store.loadDevice()).outbox).toEqual([]);
    });
});

test.each(["confirmed", "unconfirmed", "paginated"])(
  "rechecks missing tasks after a CalDAV sync token expires (%s)",
  async (scenario) => {
    const kept = { ...local(), id: "remote-1", title: "Call the plumber" };
    const deleted = { ...local(), id: "remote-2", title: "Deleted on the phone" };
    const request = input([], [kept, deleted]);
    const state = readState(request.account.state);
    const calendar = state.calendars[0];
    if (!calendar) throw new Error("Missing calendar");
    calendar.state.syncToken = "t1";
    const bindings = [kept, deleted].map(({ id }) => ({
      id,
      uid: id,
      href: `/cal/tasks/${id}.ics`,
    }));
    for (const { href, uid } of bindings) {
      calendar.state.items[href] = {
        etag: '"e1"',
        taskId: uid,
        ics: VTODO.replace("remote-1", uid),
      };
    }
    calendar.identities = { version: 1, bindings };
    request.account.state = state;
    const missing =
      scenario === "unconfirmed"
        ? ""
        : `<d:response>
    <d:href>/cal/tasks/remote-2.ics</d:href>
    <d:status>HTTP/1.1 404 Not Found</d:status>
  </d:response>`;
    const first =
      scenario === "paginated"
        ? REPORT.replace(
            "<d:sync-token>t2",
            `<d:response>
        <d:href>/cal/tasks/</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status>
      </d:response><d:sync-token>page-1`
          )
        : REPORT;
    const { fetcher } = davServer([
      on("PROPFIND", "/cal/tasks/", () => multistatus(PROPS)),
      on(
        "REPORT",
        "/cal/tasks/",
        () => multistatus(MULTIGET.replace("</d:multistatus>", `${missing}</d:multistatus>`)),
        "calendar-multiget"
      ),
      on(
        "REPORT",
        "/cal/tasks/",
        () =>
          new Response('<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>', { status: 403 }),
        "<d:sync-token>t1</d:sync-token>"
      ),
      // RFC 6578, section 3.8: a report without a token lists every member and no removed one.
      on(
        "REPORT",
        "/cal/tasks/",
        () =>
          multistatus(
            '<d:multistatus xmlns:d="DAV:"><d:sync-token>t2</d:sync-token></d:multistatus>'
          ),
        "<d:sync-token>page-1</d:sync-token>"
      ),
      on("REPORT", "/cal/tasks/", () => multistatus(first), "sync-collection"),
    ]);
    const run = runCalendar(fetcher, request);
    if (scenario === "unconfirmed") {
      await expect(run).rejects.toThrow("did not confirm");
      return;
    }
    const output = await run;
    expect(output.warnings).toEqual([]);
    expect(output.remote.tasks?.delete).toEqual(["remote-2"]);
  }
);
