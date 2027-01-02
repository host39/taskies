import { beforeAll, describe, expect, test } from "@rstest/core";
import "fake-indexeddb/auto";
import { loadTestCaldav, loadTestDomain } from "@test/domain";
import { IndexedDbStore } from "@web/store/indexeddb";
import { MemoryStore } from "@web/store/memory";
import type { Store } from "@web/store/types";
import { CaldavAdapter, calendarProjects, discover, readState, startState } from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import type { Fetch } from "@web/sync/types";
import { connectWebdav, WebdavAdapter } from "@web/sync/webdav";
import { defaultOptions } from "@web/views/options";
import { Workspace } from "@web/workspace/workspace";

const base = process.env.WEBDAV_TEST_URL;
const username = process.env.WEBDAV_TEST_USER ?? "tester";
const password = process.env.WEBDAV_TEST_PASSWORD ?? "tester-pass";
const caldav = [
  process.env.CALDAV_TEST_URL ?? "",
  process.env.CALDAV_TEST_USER ?? "",
  process.env.CALDAV_TEST_PASSWORD ?? "",
] as const;

async function folder(run: (url: string, request: Fetch) => Promise<void>) {
  const url = new URL(`taskies-${crypto.randomUUID()}/`, base).href;
  const request: Fetch = (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Basic ${btoa(`${username}:${password}`)}`);
    return fetch(path, { ...init, headers });
  };
  expect((await request(url, { method: "MKCOL" })).status).toBe(201);
  try {
    await run(url, request);
  } finally {
    await request(url, { method: "DELETE" });
  }
}

async function device(
  url: string,
  adapter = new WebdavAdapter(),
  store: Store = new MemoryStore()
) {
  const workspace = await Workspace.open(store);
  const sync = await Sync.open(workspace, store, {
    webdav: adapter,
    caldav: new CaldavAdapter(),
  });
  const state = await connectWebdav(url, username, password);
  const account = await sync.addAccount(
    { kind: "webdav", name: "Files", url, username, order: 0 },
    password,
    state
  );
  expect(sync.getState().status[account.id]?.status).toBe("synced");
  return { store, workspace, sync: () => sync.run(account.id, true), account, engine: sync };
}

describe.skipIf(!base)("WebDAV with a real server", () => {
  beforeAll(loadTestDomain);

  test("choosing Home preserves existing WebDAV preferences, including a concurrent creation", async () => {
    await folder(async (url) => {
      const view = (compact: boolean) => ({ ...defaultOptions("today"), compact });
      const first = await device(url);
      await first.workspace.setDefaults({ priority: 2 });
      await first.workspace.setViewOptions("today", view(true));
      await first.workspace.setHomeAccount(first.account.id);
      await first.sync();

      let watching = false;
      let reads = 0;
      const second = await device(
        url,
        new WebdavAdapter(async (path, init) => {
          if (
            watching &&
            init?.method === "GET" &&
            path.endsWith("taskies-sync-v1.json") &&
            ++reads === 2
          ) {
            await first.workspace.setViewOptions("upcoming", view(false));
            await first.sync();
          }
          return fetch(path, init);
        })
      );
      try {
        await second.workspace.setReminderTime("08:00:00");
        await second.workspace.setViewOptions("today", view(false));
        await second.workspace.setViewOptions("upcoming", view(true));
        await second.workspace.setHomeAccount(second.account.id);
        watching = true;
        await second.sync();
        expect(reads).toBe(2);
        expect(second.engine.getState().status[second.account.id]?.status).toBe("synced");
        expect(second.engine.pending(second.account.id)).toBe(0);
        expect(second.workspace.settings()).toMatchObject({
          homeAccount: second.account.id,
          defaults: { priority: 2 },
        });
        expect(second.workspace.viewOptions("today")?.compact).toBe(true);
        expect(second.workspace.viewOptions("upcoming")?.compact).toBe(false);
      } finally {
        first.engine.stop();
        second.engine.stop();
      }
    });
  });

  test.skipIf(!caldav.every(Boolean))("isolates a lost WebDAV reply", async () => {
    await loadTestCaldav();
    await folder(async (url) => {
      const database = `mixed-webdav-${crypto.randomUUID()}`;
      const writerStore = await IndexedDbStore.open(database);
      let loseResponse = false;
      let documentWrites = 0;
      const adapter = new WebdavAdapter(async (path, init) => {
        const response = await fetch(path, init);
        if (init?.method !== "PUT" || !path.endsWith("taskies-sync-v1.json")) return response;
        documentWrites++;
        if (!loseResponse) return response;
        expect(response.ok).toBe(true);
        loseResponse = false;
        throw new TypeError("Failed to fetch");
      });
      const writer = await device(url, adapter, writerStore);
      const [caldavUrl, caldavUser, caldavPassword] = caldav;
      const input = {
        kind: "caldav",
        name: "Calendar",
        url: caldavUrl,
        username: caldavUser,
        order: 1,
      } as const;
      const { home } = await discover(...caldav);
      const calendarAccount = await writer.engine.addAccount(
        input,
        caldavPassword,
        startState([], home)
      );
      const calendar = await writer.workspace.addProject({
        name: `Mixed DAV ${crypto.randomUUID()}`,
        account: calendarAccount.id,
      });
      try {
        const files = await writer.workspace.addProject({
          name: `Files for ${calendar.name}`,
          account: writer.account.id,
        });
        const calendarFields = { title: "Book a room", notes: "Use the upstairs room" };
        const fileFields = { title: "Send the agenda", notes: "Include the room number" };
        const meeting = await writer.workspace.addTask({
          projectId: calendar.id,
          ...calendarFields,
        });
        const agenda = await writer.workspace.addTask({ projectId: files.id, ...fileFields });
        const local = await writer.workspace.addTask({
          title: "Keep private notes on this device",
        });
        await writer.engine.runAll(true);
        expect(writer.engine.getState().status[calendarAccount.id]?.status).toBe("synced");
        expect(writer.engine.getState().status[writer.account.id]?.status).toBe("synced");

        const webdavReader = await device(url);
        expect(webdavReader.workspace.project(calendar.id)).toBeUndefined();
        expect(webdavReader.workspace.project(files.id)?.account).toBe(webdavReader.account.id);
        expect(webdavReader.workspace.snapshot().tasks).toMatchObject([
          { projectId: files.id, ...fileFields },
        ]);

        const calendarEdit = { ...calendarFields, notes: "The CalDAV edit reached the server" };
        const fileEdit = {
          ...fileFields,
          notes: "The WebDAV server saved this before losing its response",
        };
        await writer.workspace.updateTask(meeting.id, { notes: calendarEdit.notes });
        await writer.workspace.updateTask(agenda.id, { notes: fileEdit.notes });
        const writesBefore = documentWrites;
        loseResponse = true;
        await writer.engine.runAll(true);
        expect(loseResponse).toBe(false);
        expect(documentWrites).toBe(writesBefore + 1);
        expect(writer.engine.pending(writer.account.id)).toBe(1);
        expect(writer.engine.getState().status[writer.account.id]?.status).not.toBe("synced");
        expect(writer.engine.pending(calendarAccount.id)).toBe(0);
        expect(writer.engine.getState().status[calendarAccount.id]?.status).toBe("synced");
        expect((await device(url)).workspace.snapshot().tasks).toMatchObject([
          { id: agenda.id, ...fileEdit },
        ]);

        const href = readState(writer.engine.account(calendarAccount.id)?.state).calendars.find(
          (item) => item.projectId === calendar.id
        )?.state.href;
        const { calendars } = await discover(...caldav);
        expect(calendars.some((item) => item.name === files.name)).toBe(false);
        const [picked] = calendarProjects(
          calendars.filter((item) => item.href === href),
          [],
          Date.now(),
          () => crypto.randomUUID()
        );
        if (!picked) throw new Error("The new CalDAV calendar was not found.");
        const store = new MemoryStore();
        const workspace = await Workspace.open(store);
        const reader = await Sync.open(workspace, store, { caldav: new CaldavAdapter() });
        const calendarReader = await reader.addAccount(
          input,
          caldavPassword,
          startState([{ calendar: picked.calendar, projectId: picked.project.id }], home),
          { projects: { put: [picked.project] } }
        );
        expect(reader.getState().status[calendarReader.id]?.status).toBe("synced");
        expect(workspace.snapshot().tasks).toMatchObject([
          { projectId: picked.project.id, ...calendarEdit },
        ]);
        expect(workspace.project(picked.project.id)?.account).toBe(calendarReader.id);

        writer.engine.stop();
        writerStore.close();
        const reopenedStore = await IndexedDbStore.open(database);
        try {
          const reopened = await Workspace.open(reopenedStore);
          const resumed = await Sync.open(reopened, reopenedStore, {
            webdav: adapter,
            caldav: new CaldavAdapter(),
          });
          expect(resumed.pending(writer.account.id)).toBe(1);
          expect(resumed.pending(calendarAccount.id)).toBe(0);
          expect(resumed.secret(writer.account.id) === password).toBe(true);
          expect(resumed.secret(calendarAccount.id) === caldavPassword).toBe(true);
          expect(reopened.task(agenda.id)).toMatchObject(fileEdit);
          expect(reopened.task(meeting.id)).toMatchObject(calendarEdit);
          expect(reopened.task(local.id)).toEqual(local);
          await resumed.runAll(true);
          expect(resumed.getState().status[writer.account.id]?.status).toBe("synced");
          expect(resumed.getState().status[calendarAccount.id]?.status).toBe("synced");
          expect((await reopenedStore.loadDevice()).outbox).toHaveLength(0);
          expect(documentWrites).toBe(writesBefore + 1);
          expect(reopened.snapshot().tasks).toHaveLength(3);
          resumed.stop();
        } finally {
          reopenedStore.close();
        }
      } finally {
        writerStore.close();
        const saved = readState(writer.engine.account(calendarAccount.id)?.state).calendars.find(
          (item) => item.projectId === calendar.id
        );
        if (saved) {
          await fetch(new URL(saved.state.href, caldavUrl), {
            method: "DELETE",
            headers: { authorization: `Basic ${btoa(`${caldavUser}:${caldavPassword}`)}` },
          });
        }
      }
    });
  });

  for (const conflict of [false, true]) {
    test(`cross-folder retirement checks the locked revision (conflict: ${conflict})`, async () => {
      await folder(async (source) => {
        await folder(async (target) => {
          const adapter = new WebdavAdapter();
          const alice = await device(source, adapter);
          const bob = await device(source);
          const destination = await alice.engine.addAccount(
            { kind: "webdav", name: "Other", url: target, username, order: 1 },
            password,
            await connectWebdav(target, username, password)
          );
          const project = await alice.workspace.addProject({
            name: "Office",
            account: alice.account.id,
          });
          const task = await alice.workspace.addTask({ projectId: project.id, title: "Report" });
          await alice.sync();
          await bob.sync();
          const retire = adapter.retire.bind(adapter);
          adapter.retire = async (input) => {
            if (conflict) {
              await bob.workspace.addTask({ projectId: project.id, title: "New task" });
              await bob.sync();
            }
            return retire(input);
          };
          const moved = await alice.workspace.moveToAccount(project.id, destination.id);
          await alice.engine.runAll();
          const copy = await device(target);
          expect(copy.workspace.project(moved)?.account).toBe(copy.account.id);
          expect(copy.workspace.snapshot().tasks.map((row) => row.title)).toEqual(["Report"]);
          await bob.sync();
          if (conflict) {
            expect(bob.workspace.project(project.id)).toBeDefined();
            expect(bob.workspace.snapshot().tasks).toHaveLength(2);
          } else {
            expect(bob.workspace.project(project.id)).toBeUndefined();
            expect(bob.workspace.task(task.id)).toBeUndefined();
          }
        });
      });
    });
  }

  test("round-trips projects, sections, recurring tasks, notes, time, attachment bytes and deletions", async () => {
    await folder(async (url) => {
      const alice = await device(url);
      const bob = await device(url);
      const project = await alice.workspace.addProject({
        name: "Travel",
        account: alice.account.id,
      });
      const section = await alice.workspace.addSection(project.id, "Before Departure");
      const task = await alice.workspace.addTask({
        title: "A".repeat(300),
        projectId: project.id,
        sectionId: section.id,
        due: { date: "2030-02-15", time: "14:10:00" },
        recurrence: { fromCompletion: false, rule: "FREQ=DAILY" },
      });
      await alice.workspace.updateTask(task.id, {
        notes: "Bring both passports",
        estimateMinutes: 30,
      });
      await alice.workspace.addEntry({ taskId: task.id, startedAt: 1700000000000, minutes: 12 });
      const bytes = new TextEncoder().encode("Attachment bytes");
      await alice.workspace.addAttachment(task.id, {
        name: "travel.txt",
        type: "text/plain",
        bytes: bytes.buffer,
      });
      await alice.sync();
      await bob.sync();

      const received = bob.workspace.task(task.id);
      expect(received).toMatchObject({
        title: task.title,
        notes: "Bring both passports",
        estimateMinutes: 30,
        recurrence: task.recurrence,
      });
      expect(bob.workspace.project(project.id)?.account).toBe(bob.account.id);
      expect(bob.workspace.snapshot().sections).toContainEqual(section);
      expect(bob.workspace.snapshot().timeEntries).toHaveLength(1);
      const attachment = bob.workspace.snapshot().attachments[0];
      expect(attachment?.name).toBe("travel.txt");
      expect(
        new Uint8Array(
          await new Blob([(await bob.engine.download(attachment?.id ?? "")) ?? ""]).arrayBuffer()
        )
      ).toEqual(bytes);

      await bob.workspace.toggleTask(task.id);
      await bob.sync();
      await alice.sync();
      expect(alice.workspace.task(task.id)?.due?.date).toBe("2030-02-16");
      await alice.workspace.deleteTask(task.id);
      await alice.sync();
      await bob.sync();
      expect(bob.workspace.task(task.id)).toBeUndefined();
      expect(bob.workspace.snapshot().attachments).toHaveLength(0);
    });
  });

  test("keeps a restored local project when the same WebDAV folder is reconnected", async () => {
    await folder(async (url) => {
      const alice = await device(url);
      const project = await alice.workspace.addProject({
        name: "On Server",
        account: alice.account.id,
      });
      await alice.sync();

      const store = new MemoryStore();
      await store.write({
        projects: { put: [{ ...project, name: "Restored Copy", account: null }] },
      });
      const workspace = await Workspace.open(store);
      const engine = await Sync.open(workspace, store, { webdav: new WebdavAdapter() });
      const state = await connectWebdav(url, username, password);
      const account = await engine.addAccount(
        { kind: "webdav", name: "Files", url, username, order: 0 },
        password,
        state
      );
      expect(engine.getState().status[account.id]?.message).toContain("another source");
      expect(workspace.project(project.id)?.name).toBe("Restored Copy");
      expect((await device(url)).workspace.project(project.id)?.name).toBe("On Server");
    });
  });

  test("refuses missing or weak tags and leaves queued work intact", async () => {
    await folder(async (url, request) => {
      let strip = false;
      const alice = await device(
        url,
        new WebdavAdapter(async (input, init) => {
          const response = await fetch(input, init);
          if (!strip || init?.method !== "GET") return response;
          const headers = new Headers(response.headers);
          headers.set("etag", 'W/"weak"');
          return new Response(response.body, { status: response.status, headers });
        })
      );
      const project = await alice.workspace.addProject({
        name: "Preserved",
        account: alice.account.id,
      });
      await alice.sync();
      const task = await alice.workspace.addTask({ title: "Pending", projectId: project.id });
      strip = true;
      await alice.sync();
      expect(alice.engine.getState().status[alice.account.id]?.message).toContain("strong ETag");
      expect((await alice.store.loadDevice()).outbox).toHaveLength(1);

      strip = false;
      const resource = new URL("taskies-sync-v1.json", url).href;
      expect((await request(resource, { method: "DELETE" })).ok).toBe(true);
      await alice.sync();
      expect(alice.engine.getState().status[alice.account.id]?.message).toContain("missing");
      expect(alice.workspace.task(task.id)?.title).toBe("Pending");
      expect((await alice.store.loadDevice()).outbox).toHaveLength(1);
      expect((await request(resource)).status).toBe(404);
    });
  });

  test.each(["replaced", "older"] as const)(
    "pauses on a %s sync file without writing past it",
    async (problem) =>
      folder(async (url, request) => {
        const first = await device(url);
        const live = new URL("taskies-sync-v1.json", url).href;
        const project = await first.workspace.addProject({
          name: "Chores",
          account: first.account.id,
        });
        await first.sync();
        const previous = await (await request(live)).json();
        const task = await first.workspace.addTask({
          title: "Keep both copies",
          projectId: project.id,
        });
        await first.sync();
        const newest = await (await request(live)).json();
        await first.workspace.updateTask(task.id, { notes: "Unsent edit" });

        const document =
          problem === "older" ? previous : { ...newest, dataset: crypto.randomUUID() };
        expect((await request(live, { method: "PUT", body: JSON.stringify(document) })).ok).toBe(
          true
        );
        await first.sync();
        const status = first.engine.getState().status[first.account.id];
        expect(status?.status).toBe("error");
        expect(status?.message).toContain("older than this device");
        expect(first.workspace.task(task.id)?.notes).toBe("Unsent edit");
        expect((await first.store.loadDevice()).outbox).toHaveLength(1);
        expect(await (await request(live)).json()).toEqual(document);
      })
  );

  test("refuses a second connection to the same dataset", async () =>
    folder(async (url) => {
      const first = await device(url);
      const state = await connectWebdav(url, username, password);
      await expect(
        first.engine.addAccount(
          { kind: "webdav", name: "Second Name", url, username, order: 0 },
          password,
          state
        )
      ).rejects.toThrow("This WebDAV folder is already connected.");
      expect(first.engine.getState().accounts).toHaveLength(1);
    }));

  test("serializes concurrent writes and retains the local version of a conflicting record", async () => {
    await folder(async (url) => {
      const alice = await device(url);
      const bob = await device(url);
      const project = await alice.workspace.addProject({
        name: "Shared",
        account: alice.account.id,
      });
      const start = await alice.workspace.addTask({
        title: "Starting notes",
        projectId: project.id,
      });
      await alice.sync();
      await bob.sync();
      const first = await alice.workspace.addTask({ title: "Alice", projectId: project.id });
      const second = await bob.workspace.addTask({ title: "Bob", projectId: project.id });
      await Promise.all([alice.sync(), bob.sync()]);
      await Promise.all([alice.sync(), bob.sync()]);
      expect(alice.workspace.task(second.id)?.title).toBe("Bob");
      expect(bob.workspace.task(first.id)?.title).toBe("Alice");

      await alice.workspace.updateTask(start.id, { notes: "Alice version" });
      await bob.workspace.updateTask(start.id, { notes: "Bob version" });
      await alice.sync();
      await bob.sync();
      expect((await bob.store.loadDevice()).outbox).toHaveLength(1);
      expect(bob.workspace.task(start.id)?.notes).toBe("Bob version");
      expect(bob.engine.getState().status[bob.account.id]?.message).toContain("conflicting WebDAV");
      expect((await device(url)).workspace.task(start.id)?.notes).toBe("Alice version");
    });
  });

  test("undoing a synced delete brings the task and its file back", async () => {
    await folder(async (url) => {
      const alice = await device(url);
      const bob = await device(url);
      const project = await alice.workspace.addProject({ name: "Trip", account: alice.account.id });
      const task = await alice.workspace.addTask({ title: "Tickets", projectId: project.id });
      const bytes = new Uint8Array([7, 0, 255, 13, 10]);
      const { id } = await alice.workspace.addAttachment(task.id, {
        name: "ticket.bin",
        type: "application/octet-stream",
        bytes: bytes.slice().buffer,
      });
      await alice.sync();
      await alice.workspace.deleteTask(task.id);
      await alice.sync();
      await bob.sync();
      expect(bob.workspace.task(task.id)).toBeUndefined();
      await alice.workspace.undo();
      await alice.sync();
      await bob.sync();
      expect((await alice.store.loadDevice()).outbox).toHaveLength(0);
      expect(bob.workspace.task(task.id)).toEqual(alice.workspace.task(task.id));
      const file = new Blob([(await bob.engine.download(id)) ?? ""]);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    });
  });

  test("keeps both versions when a delete meets an edit", async () => {
    await folder(async (url) => {
      const alice = await device(url);
      const bob = await device(url);
      const project = await alice.workspace.addProject({ name: "Home", account: alice.account.id });
      const task = await alice.workspace.addTask({ title: "Paint", projectId: project.id });
      await alice.sync();
      await bob.sync();
      await alice.workspace.deleteTask(task.id);
      await bob.workspace.updateTask(task.id, { title: "Paint the door" });
      await alice.sync();
      await bob.sync();
      expect((await bob.store.loadDevice()).outbox).toHaveLength(1);
      expect(bob.workspace.task(task.id)?.title).toBe("Paint the door");
      expect((await device(url)).workspace.task(task.id)).toBeUndefined();
    });
  });

  test("a write whose answer was lost is not repeated", async () => {
    await folder(async (url) => {
      let lose = false;
      const alice = await device(
        url,
        new WebdavAdapter(async (input, init) => {
          const response = await fetch(input, init);
          if (!lose || init?.method !== "PUT" || !input.endsWith("taskies-sync-v1.json"))
            return response;
          lose = false;
          throw new TypeError("Failed to fetch");
        })
      );
      const project = await alice.workspace.addProject({ name: "Lost", account: alice.account.id });
      await alice.sync();
      await alice.workspace.addTask({ title: "Once", projectId: project.id });
      lose = true;
      await alice.sync();
      await alice.sync();
      expect((await alice.store.loadDevice()).outbox).toHaveLength(0);
      const fresh = await device(url);
      expect(fresh.workspace.snapshot().tasks).toEqual(alice.workspace.snapshot().tasks);
    });
  });

  test("keeps a recovery revision and the outbox if the live document becomes unreadable", async () => {
    await folder(async (url, request) => {
      const normal: Fetch = (input, init) => fetch(input, init);
      let interrupt = false;
      const alice = await device(
        url,
        new WebdavAdapter(async (input, init) => {
          if (interrupt && init?.method === "PUT" && input.endsWith("taskies-sync-v1.json")) {
            await normal(input, { ...init, body: "{" });
            throw new Error("Simulated lost connection");
          }
          return normal(input, init);
        })
      );
      const project = await alice.workspace.addProject({
        name: "Recoverable",
        account: alice.account.id,
      });
      const task = await alice.workspace.addTask({
        title: "Last good version",
        projectId: project.id,
      });
      await alice.sync();

      interrupt = true;
      await alice.workspace.updateTask(task.id, { notes: "Pending safe copy" });
      await alice.sync();
      expect((await alice.store.loadDevice()).outbox).toHaveLength(1);
      expect(alice.workspace.task(task.id)?.notes).toBe("Pending safe copy");

      interrupt = false;
      const live = new URL("taskies-sync-v1.json", url).href;
      const recovery = await request(new URL("taskies-sync-recovery.json", url).href);
      expect(recovery.ok).toBe(true);
      const recovered = await recovery.text();
      expect(recovered).toContain("Last good version");
      expect((await request(live, { method: "PUT", body: recovered })).ok).toBe(true);
      await alice.sync();
      expect((await alice.store.loadDevice()).outbox).toHaveLength(0);
      expect((await device(url)).workspace.task(task.id)?.notes).toBe("Pending safe copy");
    });
  });
});
