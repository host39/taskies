import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { createProject } from "@taskies/wasm";
import type { Collection } from "@taskies/wasm/caldav";
import { loadTestCaldav, loadTestCrypto, loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { syncKey } from "@web/store/types";
import { readState as readCalendars, startState } from "@web/sync/caldav";
import { Sync, UnsentAccountChanges } from "@web/sync/engine";
import { type Adapter, type RunInput, type RunOutput, SyncError } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestCaldav();
  await loadTestCrypto();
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
    const { stillRestorable: _restorable, restoreFileAvailable: _file, ...recorded } = input;
    this.calls.push(structuredClone(recorded));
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
  test("two simultaneous adds connect a CalDAV calendar once", async () => {
    caldav.answer = ({ account }) => ({
      state: account.state,
      remote: {},
      meta: [],
      done: [],
      warnings: [],
    });
    const add = (id: string, href: string) => {
      const calendar: Collection = {
        href,
        name: "Chores",
        readOnly: false,
      };
      const project = createProject({ name: "Chores", order: 0 }, id, clock);
      return sync.addAccount(
        {
          kind: "caldav",
          name: "Calendar",
          url: "https://calendar.example.com",
          username: "sam",
          order: 0,
        },
        "password",
        startState([{ calendar, projectId: id }], "/cal/"),
        { projects: { put: [project] } }
      );
    };
    const results = await Promise.allSettled([
      add("one", "/cal/tasks/"),
      add("two", "https://calendar.example.com/cal/tasks"),
    ]);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toMatchObject({
      message: "One or more selected calendars are already connected.",
    });
    expect((await store.loadDevice()).accounts).toHaveLength(1);
    expect(workspace.snapshot().projects.filter((project) => !project.inbox)).toHaveLength(1);
    expect(caldav.calls).toHaveLength(1);
    await add("three", "/cal/elsewhere/");
    expect((await store.loadDevice()).accounts).toHaveLength(2);
  });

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

  test("only a valid calendar correction from the original account and list repairs a hidden title", async () => {
    const connect = (name: string) =>
      sync.addAccount(
        { kind: "caldav", name, url: `https://${name}.example.com/dav`, username: "sam", order: 0 },
        "calendar-password"
      );
    const owner = await connect("owner");
    const other = await connect("other");
    const list = await workspace.addProject({ name: "Original list", account: owner.id });
    const sibling = await workspace.addProject({ name: "Sibling list", account: owner.id });
    const foreign = await workspace.addProject({ name: "Another account", account: other.id });
    const task = await workspace.addTask({ title: "Before", projectId: list.id });
    await sync.run(owner.id);
    await sync.run(other.id);
    const hidden = { ...task, title: "" };
    await store.write({ tasks: { put: [hidden] } });

    const reopened = await Workspace.open(store);
    const engine = await Sync.open(reopened, store, { caldav });
    expect(reopened.quarantined("tasks", task.id)).toBe(true);
    const corrected = { ...task, title: "Corrected", updatedAt: task.updatedAt + 1 };
    const suggest = (candidate: typeof task) => {
      caldav.answer = () => ({
        state: {},
        remote: { tasks: { put: [candidate] } },
        meta: [],
        done: [],
        warnings: [],
      });
    };
    for (const [source, candidate] of [
      [other.id, { ...corrected, projectId: foreign.id }],
      [owner.id, { ...corrected, projectId: sibling.id }],
      [owner.id, { ...corrected, title: "" }],
    ] as const) {
      suggest(candidate);
      await engine.run(source);
      expect(reopened.task(task.id)).toBeUndefined();
      expect((await store.load()).tasks).toContainEqual(hidden);
    }
    suggest(corrected);
    await engine.run(owner.id);
    expect(reopened.quarantined("tasks", task.id)).toBe(false);
    expect(reopened.task(task.id)).toEqual(corrected);
    expect((await Workspace.open(store)).task(task.id)).toEqual(corrected);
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

  test("keeps an existing project and its tasks with their original account", async () => {
    const first = await account("First");
    const second = await account("Second");
    const project = await workspace.addProject({ name: "Original", account: first });
    const task = await workspace.addTask({ title: "Keep this task", projectId: project.id });
    await workspace.setHomeAccount(first);
    adapter.answer = () => ({
      state: {},
      remote: {
        projects: { put: [{ ...project, name: "Another copy" }] },
        tasks: { delete: [task.id] },
        settings: { put: [{ ...workspace.settings(), parallelTimers: true }] },
      },
      meta: [],
      done: [],
      warnings: [],
    });
    await sync.run(second);
    expect(workspace.project(project.id)).toEqual(project);
    expect(workspace.task(task.id)).toEqual(task);
    expect(workspace.settings().parallelTimers).not.toBe(true);
    expect(sync.getState().status[second]?.message).toContain("another account");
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

  test("selecting Home after the first pull replays skipped labels and settings after restart", async () => {
    adapter.answer = ({ account, changes }) => {
      const cursor = (account.state as { cursor?: number } | null)?.cursor ?? 0;
      const label = {
        id: "travel",
        name: "Travel",
        color: "",
        order: 0,
        createdAt: 1,
        updatedAt: 2,
      };
      return {
        state: { cursor: 3 },
        remote:
          cursor === 0
            ? {
                labels: { put: [label] },
                settings: {
                  put: [{ id: "settings", order: 0, defaults: {}, parallelTimers: true }],
                },
              }
            : {},
        done: changes.map(({ entry }) => entry.id),
        warnings: [],
        meta: [],
      };
    };
    const id = await account();
    expect(workspace.snapshot().labels).toHaveLength(0);
    await workspace.setHomeAccount(id);
    const reopened = await Workspace.open(store);
    const engine = await Sync.open(reopened, store, { taskies: adapter });
    await engine.run(id);
    expect(reopened.snapshot().labels.map((row) => row.name)).toEqual(["Travel"]);
    expect(reopened.settings()).toMatchObject({ homeAccount: id, parallelTimers: true });
    expect(adapter.calls[0]?.changes).toHaveLength(0);
    expect(engine.pending(id)).toBe(0);
    await engine.run(id);
    expect(adapter.calls.at(-1)?.account.state).toMatchObject({ cursor: 3 });
  });

  test("Home adopts a settings tombstone without losing device account choices", async () => {
    const id = await account();
    await workspace.setReminderTime("08:00:00");
    await workspace.setDefaultAccount(id);
    await workspace.setHomeAccount(id);
    adapter.answer = ({ changes }) => {
      expect(changes).toEqual([]);
      return {
        state: { cursor: 1 },
        remote: { settings: { delete: ["settings"] } },
        done: [],
        meta: [{ id: syncKey(id, "settings", "settings"), seq: 1 }],
        warnings: [],
      };
    };

    await sync.run(id);
    expect(workspace.settings()).toEqual({
      id: "settings",
      order: 0,
      defaults: {},
      homeAccount: id,
      defaultAccount: id,
    });
    expect(sync.pending(id)).toBe(0);
  });

  test("an edit that wins against this device's project deletion revives that project", async () => {
    const id = await account();
    const project = await workspace.addProject({ account: id, name: "Garden" });
    const task = await workspace.addTask({ projectId: project.id, title: "Prune" });
    await sync.run(id);
    await workspace.deleteProject(project.id);
    adapter.answer = ({ changes }) => ({
      state: {},
      meta: [],
      warnings: [],
      done: changes.map(({ entry }) => entry.id),
      remote: changes.some(({ entry, data }) => entry.kind === "tasks" && data === null)
        ? { tasks: { put: [{ ...task, title: "Keep this task" }] } }
        : {},
    });
    await sync.run(id);
    expect(workspace.task(task.id)?.title).toBe("Keep this task");
    expect(workspace.project(project.id)?.account).toBe(id);
    expect(sync.getState().status[id]?.message).toBeUndefined();
  });

  test("the home account gets labels and settings without device fields", async () => {
    const id = await account();
    await workspace.addLabel("errand");
    await workspace.setReminderTime("08:00:00");
    await workspace.setHomeAccount(id);
    await sync.run(id);
    expect(adapter.calls[0]?.changes).toEqual([]);
    const changes = adapter.calls[1]?.changes ?? [];
    expect(changes.map((change) => change.entry.kind).sort()).toEqual(["labels", "settings"]);
    expect(changes.every(({ entry }) => entry.initializeHome)).toBe(true);
    const settings = changes.find((change) => change.entry.kind === "settings")?.data;
    expect(settings).toMatchObject({ reminderTime: "08:00:00" });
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

  test("an unconfirmed project stays in its original account", async () => {
    const first = await account("First");
    const second = await account("Second");
    const project = await workspace.addProject({ name: "Work", account: first });
    const task = await workspace.addTask({ title: "Call", projectId: project.id });
    await expect(workspace.moveToAccount(project.id, second)).rejects.toThrow("Sync this project");
    expect(workspace.project(project.id)?.account).toBe(first);
    expect(workspace.task(task.id)?.projectId).toBe(project.id);
    expect(sync.pending(second)).toBe(0);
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
    expect(adapter.calls.some(({ changes }) => changes.length === 2)).toBe(true);
  });

  test("account removal reviews unsent edits again when another tab saves during deletion", async () => {
    const id = await account();
    const project = await workspace.addProject({ name: "Work", account: id });
    const task = await workspace.addTask({ title: "Written on the train", projectId: project.id });
    await sync.run(id);
    adapter.answer = () => {
      throw new SyncError("Offline", "offline");
    };
    await workspace.updateTask(task.id, { notes: "First offline edit" });
    const review = async (previous?: UnsentAccountChanges) => {
      const result = await sync.removeAccount(id, false, previous).catch((error: unknown) => error);
      if (!(result instanceof UnsentAccountChanges))
        throw new Error("Expected an unsent changes review");
      expect(result.count).toBe(1);
      expect((await store.loadDevice()).accounts.some((row) => row.id === id)).toBe(true);
      expect(sync.hasSecret(id)).toBe(true);
      return result;
    };
    const first = await review();
    expect((await store.load()).tasks[0]?.notes).toBe("First offline edit");
    expect(adapter.calls.at(-1)?.changes[0]?.entry.record).toBe(task.id);

    const other = await Workspace.open(store);
    const secondTab = await Sync.open(other, store, {});
    try {
      const write = store.write.bind(store);
      store.write = async (...args) => {
        store.write = write;
        await other.updateTask(task.id, { notes: "A newer edit" });
        return write(...args);
      };
      const renewed = await review(first);
      expect((await store.load()).tasks[0]?.notes).toBe("A newer edit");
      expect((await store.loadDevice()).outbox).toHaveLength(1);
      await sync.removeAccount(id, false, renewed);
      expect((await store.load()).tasks).toEqual([]);
      expect((await store.loadDevice()).outbox).toEqual([]);
    } finally {
      secondTab.stop();
    }
  });

  test("new projects go to the default account", async () => {
    const id = await account();
    await workspace.setDefaultAccount(id);
    expect((await workspace.addProject("Work")).account).toBe(id);
    expect((await workspace.addProject({ name: "Here", account: "" })).account).toBeUndefined();
  });

  test("an account that only its devices can open is shown as such; its header is kept", async () => {
    const id = await account();
    const header = {
      scheme: "rsauth/v1",
      kid: "k2",
      epoch: 3,
      verifier: "v",
      seal: "s",
      slots: [],
    };
    const run = (access: "server" | "end_to_end") => () => ({
      state: { cursor: 1, vault: "k2" },
      remote: {},
      meta: [],
      done: [],
      warnings: [],
      vault: header,
      memory: { kid: "k2", epoch: 3, verifier: "v", access },
    });
    adapter.answer = run("end_to_end");
    await sync.run(id);
    expect(sync.encryption(id)).toMatchObject({ access: "end_to_end", unlocked: false });
    expect(sync.vault(id)).toEqual(header);
    expect(sync.plainBlocked("caldav")).toContain("Only your devices can open Server");
    adapter.answer = run("server");
    await sync.run(id);
    expect(sync.encryption(id).access).toBe("server");
    expect(sync.plainBlocked("caldav")).toBeUndefined();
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
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stale = sync.account(id)?.state;
      caldav.answer = async () => {
        await wait;
        return { state: stale, remote: {}, meta: [], done: [], warnings: [] };
      };
      const running = sync.run(id);
      const adding = sync.addCalendars(id, [list("/cal/sam/chores/", "Chores")]);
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

    test("CalDAV accounts take projects unless a Taskies account is for its devices only", async () => {
      const caldavId = await caldavAccount();
      const taskiesId = await account();
      expect(
        sync
          .projectAccounts()
          .map((row) => row.id)
          .sort()
      ).toEqual([caldavId, taskiesId].sort());
      adapter.answer = () => ({
        state: { vault: "k1" },
        memory: { kid: "k1", epoch: 1, verifier: "v", access: "end_to_end" },
        remote: {},
        meta: [],
        done: [],
        warnings: [],
      });
      await sync.run(taskiesId);
      expect(sync.projectAccounts().map((row) => row.id)).toEqual([taskiesId]);
      await expect(sync.addCalendars(caldavId, [list("/cal/sam/x/", "X")])).rejects.toThrow(
        "Only your devices can open"
      );
    });
  });
});
