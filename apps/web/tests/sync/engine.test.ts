import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import type { Collection } from "@taskies/wasm/caldav";
import { loadTestCaldav, loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { readState as readCalendars } from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import { type Adapter, type RunInput, type RunOutput, SyncError } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCaldav();
});

class FakeAdapter implements Adapter {
  calls: RunInput[] = [];
  answer: (input: RunInput) => Promise<RunOutput> | RunOutput = (input) => ({
    state: { runs: this.calls.length },
    remote: {},
    meta: [],
    done: input.changes.map((change) => change.entry.id),
    warnings: [],
  });

  async run({ progress: _, ...input }: RunInput): Promise<RunOutput> {
    this.calls.push(structuredClone(input));
    return this.answer(input);
  }
}

let store: MemoryStore;
let workspace: Workspace;
let adapter: FakeAdapter;
let caldav: FakeAdapter;
let sync: Sync;
let clock: number;

async function account(name = "Server"): Promise<string> {
  const created = await sync.addAccount(
    { kind: "taskies", name, url: "https://tasks.example.com", order: 0 },
    "token"
  );
  adapter.calls = [];
  return created.id;
}

beforeEach(async () => {
  store = new MemoryStore();
  clock = 1_000;
  let next = 0;
  workspace = await Workspace.open(
    store,
    () => clock++,
    () => `id-${++next}`
  );
  adapter = new FakeAdapter();
  caldav = new FakeAdapter();
  sync = await Sync.open(
    workspace,
    store,
    { taskies: adapter, caldav },
    { now: () => clock, id: () => `acc-${++next}` }
  );
});

describe("sync engine", () => {
  test("startup quarantine leaves pending edits intact and syncs healthy rows", async () => {
    const id = await account();
    const project = await workspace.addProject({ name: "Work", account: id });
    const pending = await workspace.addTask({ title: "Draft", projectId: project.id });
    const good = await workspace.addTask({ title: "Send", projectId: project.id });
    await workspace.startTimer(pending.id);
    const timer = workspace.getState().timeEntries[0];
    const invalid = { ...pending, title: "" };
    await store.write({ tasks: { put: [invalid] } });
    const restarted = await Workspace.open(store);
    const fresh = await Sync.open(restarted, store, { taskies: adapter });
    await fresh.run(id);
    const sent = adapter.calls.flatMap((call) => call.changes);
    expect(sent.some(({ entry }) => entry.record === pending.id)).toBe(false);
    expect(sent.some(({ entry }) => entry.record === good.id)).toBe(true);
    expect((await store.loadDevice()).outbox.map(({ record }) => record)).toEqual([
      pending.id,
      timer.id,
    ]);
    expect((await store.load()).tasks).toContainEqual(invalid);
    await fresh.removeAccount(id, true);
    expect(fresh.account(id)).toBeUndefined();
    expect(restarted.task(good.id)?.title).toBe("Send");
  });

  test("records nothing while no account exists", async () => {
    await workspace.addTask({ title: "Local" });
    expect((await store.loadDevice()).outbox).toEqual([]);
  });

  test("pushes a project's records and clears the outbox", async () => {
    const id = await account();
    const project = await workspace.addProject({ name: "Work", account: id });
    const task = await workspace.addTask({ title: "Call", projectId: project.id });
    await workspace.addTask({ title: "Inbox task" });
    expect((await store.loadDevice()).outbox.map((entry) => entry.id).sort()).toEqual(
      [syncKey(id, "projects", project.id), syncKey(id, "tasks", task.id)].sort()
    );

    await sync.run(id);
    const [call] = adapter.calls;
    expect(call?.secret).toBe("token");
    const pushed = call?.changes.map((change) => change.data?.id).sort();
    expect(pushed).toEqual([project.id, task.id].sort());
    // The account id stays on the device.
    const projectData = call?.changes.find((change) => change.entry.kind === "projects")?.data;
    expect(projectData && "account" in projectData).toBe(false);
    expect((await store.loadDevice()).outbox).toEqual([]);
    expect(sync.getState().status[id]?.status).toBe("synced");
    expect(sync.account(id)?.state).toEqual({ runs: 1 });
  });

  test("applies remote changes without the outbox or undo", async () => {
    const id = await account();
    const project = await workspace.addProject({ name: "Work", account: id });
    await sync.run(id);
    workspace.dismissUndo();
    adapter.answer = () => ({
      state: {},
      remote: {
        tasks: {
          put: [
            {
              ...workspace.task("none"),
              id: "remote-1",
              projectId: project.id,
              sectionId: null,
              parentId: null,
              title: "From the server",
              notes: "",
              due: null,
              start: null,
              recurrence: null,
              priority: 4,
              labels: [],
              order: 0,
              completedAt: null,
              createdAt: 1,
              updatedAt: 1,
            } as never,
          ],
        },
        projects: { put: [{ ...project, name: "Renamed", account: undefined }] },
      },
      meta: [{ id: syncKey(id, "tasks", "remote-1"), seq: 7 }],
      done: [],
      warnings: [],
    });
    await sync.run(id);
    expect(workspace.task("remote-1")?.title).toBe("From the server");
    expect(workspace.project(project.id)?.account).toBe(id);
    expect(workspace.getState().undo).toBeNull();
    const device = await store.loadDevice();
    expect(device.outbox).toEqual([]);
    expect(device.meta).toEqual([{ id: syncKey(id, "tasks", "remote-1"), seq: 7 }]);
  });

  test("preserves the local Inbox while importing a remote list", async () => {
    const id = await account();
    const inbox = workspace.inbox();
    const localTask = await workspace.addTask({ title: "Local task" });
    const project = await workspace.addProject({ name: "Work", account: id });
    adapter.answer = () => ({
      state: {},
      remote: {
        projects: {
          put: [
            { ...inbox, name: "Remote Inbox", inbox: false },
            { ...project, name: "Updated Work" },
          ],
        },
        tasks: { delete: [localTask.id] },
      },
      meta: [],
      done: [],
      warnings: [],
    });
    await sync.run(id);
    expect(workspace.inbox()).toEqual(inbox);
    expect(workspace.task(localTask.id)).toEqual(localTask);
    expect(workspace.project(project.id)?.name).toBe("Updated Work");
  });

  test("keeps the first shared origin across moves, offline edits and deletion", async () => {
    const id = await account();
    const source = await workspace.addProject({ name: "Team", account: id });
    const target = await workspace.addProject({ name: "Work", account: id });
    const task = await workspace.addTask({ title: "Call", projectId: source.id });
    adapter.answer = (input) => ({
      state: { shares: { [source.id]: { role: "editor", owner: "u2" } } },
      remote: {},
      meta: [],
      done: input.changes.map(({ entry }) => entry.id),
      warnings: [],
    });
    await sync.run(id);
    await workspace.moveTask(task.id, { projectId: target.id });
    await workspace.updateTask(task.id, { title: "Call tomorrow" });
    await workspace.deleteTask(task.id);
    expect((await store.loadDevice()).outbox[0]?.sourceList).toBe(source.id);
    await sync.run(id);
    const change = adapter.calls.at(-1)?.changes[0];
    expect(change?.data).toBeNull();
    expect(change?.entry.sourceList).toBe(source.id);
    expect((await store.loadDevice()).outbox).toEqual([]);
  });

  test("a second edit follows a move only after the server accepts it", async () => {
    const id = await account();
    const source = await workspace.addProject({ name: "First", account: id });
    const target = await workspace.addProject({ name: "Second", account: id });
    const task = await workspace.addTask({ title: "Call", projectId: source.id });
    const state = {
      shares: {
        [source.id]: { role: "editor", owner: "u2" },
        [target.id]: { role: "editor", owner: "u3" },
      },
    };
    let moving = false;
    adapter.answer = async (input) => {
      if (moving) {
        moving = false;
        await workspace.updateTask(task.id, { title: "Call tomorrow" });
      }
      const done = input.changes.map(({ entry }) => entry.id);
      return { state, remote: {}, meta: [], done, accepted: new Set(done), warnings: [] };
    };
    await sync.run(id);
    adapter.calls = [];
    await workspace.moveTask(task.id, { projectId: target.id });
    moving = true;
    await sync.run(id);
    expect(adapter.calls.map(({ changes }) => changes[0]?.entry.sourceList)).toEqual([
      source.id,
      target.id,
    ]);
    expect(adapter.calls.at(-1)?.changes[0]?.data?.title).toBe("Call tomorrow");
    expect((await store.loadDevice()).outbox).toEqual([]);
  });

  test("keeps entries changed again during a run", async () => {
    const id = await account();
    const project = await workspace.addProject({ name: "Work", account: id });
    let release: () => void = () => undefined;
    adapter.answer = async (input) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        state: {},
        remote: { projects: { put: [{ ...project, name: "Server name" }] } },
        meta: [],
        done: input.changes.map((change) => change.entry.id),
        warnings: [],
      };
    };
    const running = sync.run(id);
    await Promise.resolve();
    await workspace.renameProject(project.id, "Edited meanwhile");
    release();
    await running;
    expect(workspace.project(project.id)?.name).toBe("Edited meanwhile");
    expect((await store.loadDevice()).outbox.map((entry) => entry.record)).toEqual([project.id]);
  });

  test("one failing account does not block another", async () => {
    const bad = await account("Bad");
    const good = await account("Good");
    adapter.answer = (input) => {
      if (input.account.id === bad) throw new SyncError("The server cannot be reached.", "offline");
      return { state: {}, remote: {}, meta: [], done: [], warnings: [] };
    };
    await sync.runAll();
    expect(sync.getState().status[bad]?.status).toBe("offline");
    expect(sync.getState().status[good]?.status).toBe("synced");
  });

  test("waits as long as a 429 asks, unless forced", async () => {
    const id = await account();
    adapter.answer = () => {
      throw new SyncError("Too many requests.", "error", 30_000);
    };
    await sync.run(id);
    expect(adapter.calls).toHaveLength(1);
    await sync.run(id);
    expect(adapter.calls).toHaveLength(1);
    clock += 31_000;
    await sync.run(id);
    expect(adapter.calls).toHaveLength(2);
    await sync.run(id, true);
    expect(adapter.calls).toHaveLength(3);
  });

  test("a 401 marks the account signed out", async () => {
    const id = await account();
    adapter.answer = () => {
      throw new SyncError("Your session ended. Sign in again.", "signedOut");
    };
    await sync.run(id);
    expect(sync.getState().status[id]).toMatchObject({ status: "signedOut" });
  });

  test("the home account gets labels and settings without device fields", async () => {
    const id = await account();
    await workspace.addLabel("errand");
    await workspace.setHomeAccount(id);
    await sync.run(id);
    const changes = adapter.calls[0]?.changes ?? [];
    expect(changes.map((change) => change.entry.kind).sort()).toEqual(["labels", "settings"]);
    const settings = changes.find((change) => change.entry.kind === "settings")?.data;
    expect(settings && "homeAccount" in settings).toBe(false);

    adapter.answer = () => ({
      state: {},
      remote: { settings: { put: [{ id: "settings", order: 0, defaults: { priority: 1 } }] } },
      meta: [],
      done: [],
      warnings: [],
    });
    await sync.run(id);
    expect(workspace.settings()).toMatchObject({ homeAccount: id, defaults: { priority: 1 } });
  });

  test("moving a project queues it for both accounts", async () => {
    const first = await account("First");
    const second = await account("Second");
    const project = await workspace.addProject({ name: "Work", account: first });
    const task = await workspace.addTask({ title: "Call", projectId: project.id });
    await sync.runAll();
    adapter.calls = [];

    await workspace.moveToAccount(project.id, second);
    await sync.runAll();
    const by = (id: string) => adapter.calls.find((call) => call.account.id === id);
    const removed = by(first)?.changes.map((change) => [change.entry.record, change.data]);
    expect(removed?.sort()).toEqual(
      [
        [project.id, null],
        [task.id, null],
      ].sort()
    );
    const added = by(second)?.changes.map((change) => change.data?.id);
    expect(added?.sort()).toEqual([project.id, task.id].sort());
  });

  test("removing an account keeps or deletes its projects", async () => {
    const id = await account();
    const kept = await workspace.addProject({ name: "Kept", account: id });
    await sync.removeAccount(id, true);
    expect(workspace.project(kept.id)?.account).toBeUndefined();
    expect(sync.getState().accounts).toEqual([]);
    expect(await store.loadDevice()).toEqual({ accounts: [], secrets: [], outbox: [], meta: [] });

    const other = await account("Other");
    const gone = await workspace.addProject({ name: "Gone", account: other });
    await workspace.addTask({ title: "Inside", projectId: gone.id });
    await sync.removeAccount(other, false);
    expect(workspace.project(gone.id)).toBeUndefined();
    expect(workspace.getState().tasks).toEqual([]);
  });

  test("new projects go to the default account", async () => {
    const id = await account();
    await workspace.setDefaultAccount(id);
    expect((await workspace.addProject("Work")).account).toBe(id);
    expect((await workspace.addProject({ name: "Here", account: "" })).account).toBeUndefined();
  });

  test("a key vault turns encryption on; its header is kept", async () => {
    const id = await account();
    const header = {
      scheme: "rsauth/v1",
      kid: "k2",
      epoch: 3,
      verifier: "v",
      seal: "s",
      slots: [],
    };
    adapter.answer = () => ({
      state: { cursor: 1, vault: "k2", vaultEpoch: 3 },
      remote: {},
      meta: [],
      done: [],
      warnings: [],
      vault: header,
    });
    await sync.run(id);
    expect(sync.encryption(id)).toMatchObject({ enabled: true, unlocked: false });
    expect(sync.vault(id)).toEqual(header);
    expect(sync.plainBlocked("caldav")).toContain("End-to-end encryption is on for Server");
    adapter.answer = () => ({
      state: { cursor: 2 },
      remote: {},
      meta: [],
      done: [],
      warnings: [],
      vault: null,
    });
    await sync.run(id);
    expect(sync.encryption(id).enabled).toBe(false);
    expect(sync.vault(id)).toBeUndefined();
  });

  describe("CalDAV task lists", () => {
    const list = (href: string, name: string): Collection => ({ href, name, readOnly: false });

    async function caldavAccount(): Promise<string> {
      // The fake keeps the state it gets, as the real adapter keeps its calendars.
      caldav.answer = (input) => ({
        state: input.account.state,
        remote: {},
        meta: [],
        done: input.changes.map((change) => change.entry.id),
        warnings: [],
      });
      const created = await sync.addAccount(
        {
          kind: "caldav",
          name: "Nextcloud",
          url: "https://dav.example.com",
          username: "sam",
          order: 0,
        },
        "app-password",
        { home: "/cal/sam/", calendars: [] }
      );
      caldav.calls = [];
      return created.id;
    }

    test("adds task lists as projects of the account and skips synced ones", async () => {
      const id = await caldavAccount();
      await sync.addCalendars(id, [list("/cal/sam/chores/", "Chores")]);
      await sync.addCalendars(id, [
        list("https://dav.example.com/cal/sam/chores/", "Chores again"),
        list("/cal/sam/garden/", "Garden"),
      ]);
      const state = readCalendars(sync.account(id)?.state);
      expect(state.home).toBe("/cal/sam/");
      expect(state.calendars.map((calendar) => [calendar.name, calendar.state.href])).toEqual([
        ["Chores", "/cal/sam/chores/"],
        ["Garden", "/cal/sam/garden/"],
      ]);
      for (const calendar of state.calendars) {
        const project = workspace.project(calendar.projectId);
        expect([project?.name, project?.account]).toEqual([calendar.name, id]);
      }
      // Each addition syncs right away.
      expect(caldav.calls).toHaveLength(2);
    });

    test("stopping a list keeps its projects local and leaves the server alone", async () => {
      const id = await caldavAccount();
      await sync.addCalendars(id, [list("/cal/sam/chores/", "Chores")]);
      const [calendar] = readCalendars(sync.account(id)?.state).calendars;
      const projectId = calendar?.projectId ?? "";
      const sub = await workspace.addProject({ name: "Sub", parentId: projectId });
      const task = await workspace.addTask({ title: "Mow", projectId: sub.id });
      expect(sync.pending(id)).toBe(2);

      await sync.removeCalendar(id, projectId);
      expect(workspace.project(projectId)?.account).toBeUndefined();
      expect(workspace.project(sub.id)?.account).toBeUndefined();
      expect(workspace.task(task.id)?.title).toBe("Mow");
      expect(readCalendars(sync.account(id)?.state).calendars).toEqual([]);
      // No deletions go out for them.
      expect(sync.pending(id)).toBe(0);
      expect((await store.loadDevice()).outbox).toEqual([]);
      caldav.calls = [];
      await sync.run(id);
      expect(caldav.calls[0]?.changes).toEqual([]);
    });

    test("a list change waits for the run in flight", async () => {
      const id = await caldavAccount();
      let release: () => void = () => undefined;
      const stale = sync.account(id)?.state;
      caldav.answer = async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { state: stale, remote: {}, meta: [], done: [], warnings: [] };
      };
      const running = sync.run(id);
      const adding = sync.addCalendars(id, [list("/cal/sam/chores/", "Chores")]);
      await Promise.resolve();
      release();
      await running;
      caldav.answer = (input) => ({
        state: input.account.state,
        remote: {},
        meta: [],
        done: [],
        warnings: [],
      });
      await adding;
      expect(readCalendars(sync.account(id)?.state).calendars.map((c) => c.name)).toEqual([
        "Chores",
      ]);
    });

    test("CalDAV accounts take projects unless a Taskies account encrypts", async () => {
      const caldavId = await caldavAccount();
      const taskiesId = await account();
      expect(
        sync
          .projectAccounts()
          .map((row) => row.id)
          .sort()
      ).toEqual([caldavId, taskiesId].sort());
      adapter.answer = () => ({
        state: { vault: "k1", vaultEpoch: 1 },
        remote: {},
        meta: [],
        done: [],
        warnings: [],
      });
      await sync.run(taskiesId);
      expect(sync.projectAccounts().map((row) => row.id)).toEqual([taskiesId]);
      await expect(sync.addCalendars(caldavId, [list("/cal/sam/x/", "X")])).rejects.toThrow(
        "End-to-end encryption is on"
      );
    });
  });
});
