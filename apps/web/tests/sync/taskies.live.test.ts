// Opt-in tests of whole Taskies devices (workspace, outbox, engine, adapter) against a real API
// with Postgres (`docs/sync.md`, "Retention and Recovery"). They run only when TASKIES_TEST_URL
// is set; `tests/support/taskies-server.sh` (`make test-sync`) starts a server on a database of
// its own. Every test registers its own user.

import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Task } from "@taskies/wasm";
import { exportBackup, openBackup, planImport } from "@taskies/wasm/backup";
import { loadTestBackup, loadTestCrypto, loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { KINDS } from "@web/store/types";
import { register, wipe } from "@web/sync/auth";
import { Sync } from "@web/sync/engine";
import { TaskiesAdapter } from "@web/sync/taskies";
import type { Fetch } from "@web/sync/types";
import { INBOX, Workspace } from "@web/workspace/workspace";

const SERVER = process.env.TASKIES_TEST_URL ?? "";
const PASSPHRASE = "seven quiet otters cross the river";
const NO_SETUP = "";

// One clock for every device, so "later" means later in the test.
let clock = Date.UTC(2026, 11, 7, 9, 0);
const now = () => {
  clock += 1_000;
  return clock;
};

/** Registers a user and returns the session token. */
async function user(setupToken = NO_SETUP): Promise<string> {
  const username = `sync${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const password = crypto.randomUUID();
  const signed = await register(SERVER, { username, displayName: username, password, setupToken });
  wipe(signed);
  return signed.outcome.token;
}

/** The network of one device: `offline` refuses every request, `lose` drops the next answer. */
class Network {
  offline = false;
  /** Lets the matching request reach the server, then loses its answer, once. */
  lose: ((url: string, init?: RequestInit) => boolean) | undefined;

  readonly fetch: Fetch = async (input, init) => {
    if (this.offline) throw new TypeError("Failed to fetch");
    const response = await fetch(input, init);
    if (this.lose?.(String(input), init)) {
      this.lose = undefined;
      await response.arrayBuffer();
      throw new TypeError("Failed to fetch");
    }
    return response;
  };
}

class Device {
  readonly network = new Network();
  account = "";

  private constructor(
    readonly store: MemoryStore,
    public workspace: Workspace,
    public sync: Sync
  ) {}

  /** A new device signed in to the account, after its first sync. */
  static async open(token: string): Promise<Device> {
    const store = new MemoryStore();
    const workspace = await Workspace.open(store, now);
    const network = new Network();
    const device = new Device(store, workspace, await Device.engine(workspace, store, network));
    Object.assign(device, { network });
    const { id } = await device.sync.addAccount(
      { kind: "taskies", name: "Tasks", url: SERVER, order: 0 },
      token
    );
    device.account = id;
    await workspace.setHomeAccount(id);
    return device;
  }

  private static engine(workspace: Workspace, store: MemoryStore, network: Network) {
    const adapters = { taskies: new TaskiesAdapter(network.fetch) };
    return Sync.open(workspace, store, adapters, { now });
  }

  /** Closes the app and opens it again on the same storage. */
  async restart(): Promise<void> {
    this.sync.stop();
    this.workspace = await Workspace.open(this.store, now);
    this.sync = await Device.engine(this.workspace, this.store, this.network);
  }

  get status() {
    return this.sync.getState().status[this.account];
  }

  /** Syncs and expects a clean result with nothing left to push. */
  async synced(): Promise<void> {
    await this.sync.runAll(true);
    expect(this.status).toMatchObject({ status: "synced", message: undefined });
    expect(this.sync.pending(this.account)).toBe(0);
  }

  /** Syncs and expects the run to fail with the changes still queued. */
  async fails(status: string): Promise<void> {
    await this.sync.runAll(true);
    expect(this.status.status).toBe(status);
    expect(this.sync.pending(this.account)).toBeGreaterThan(0);
  }

  task(id: string): Task | undefined {
    return this.workspace.task(id);
  }

  /** Every synced record, without the fields that only mean something on one device. */
  records() {
    const snapshot = this.workspace.snapshot();
    return Object.fromEntries(
      KINDS.map((kind) => {
        const rows = (snapshot[kind] as { id: string }[])
          .filter((row) => row.id !== INBOX)
          .map((row) => {
            const local = { account: undefined, homeAccount: undefined, defaultAccount: undefined };
            return JSON.parse(JSON.stringify({ ...row, ...local })) as { id: string };
          })
          .sort((left, right) => (left.id < right.id ? -1 : 1));
        return [kind, rows];
      })
    );
  }

  async bytes(id: string): Promise<Uint8Array> {
    const file = (await this.workspace.blob(id)) ?? (await this.sync.download(id));
    if (!file) throw new Error("The file is on neither the device nor its server.");
    return new Uint8Array(file);
  }
}

/** Two devices of one user that share a project with one task. */
async function pair() {
  const token = await user();
  const one = await Device.open(token);
  const project = await one.workspace.addProject({ name: "Garden", account: one.account });
  const task = await one.workspace.addTask({ projectId: project.id, title: "Prune roses" });
  await one.synced();
  const two = await Device.open(token);
  await two.synced();
  return { token, one, two, project, task };
}

function file(size: number): ArrayBuffer {
  return Uint8Array.from({ length: size }, (_, index) => (index * 31 + (index >> 8)) % 256).buffer;
}

/** A project that uses every kind of record, with an attachment. */
async function fill(device: Device) {
  const { workspace } = device;
  const project = await workspace.addProject({
    name: "Winter trip ❄",
    color: "teal",
    account: device.account,
  });
  const child = await workspace.addProject({ name: "Packing", parentId: project.id });
  const section = await workspace.addSection(project.id, "Bookings");
  const label = await workspace.addLabel("travel", "red");
  const parent = await workspace.addTask({
    projectId: project.id,
    sectionId: section.id,
    title: "Book the train",
    notes: 'Check the "quiet" coach.\nWindow seat, naïve café ☕',
    due: { date: "2026-12-22", time: "10:15:00" },
    recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
    priority: 1,
    labels: [label.id],
  });
  await workspace.updateTask(parent.id, {
    estimateMinutes: 45,
    reminders: [{ kind: "beforeDue", minutes: 30 }],
  });
  await workspace.addTask({ projectId: project.id, parentId: parent.id, title: "Compare fares" });
  await workspace.addTask({ projectId: child.id, title: "Boots" });
  await workspace.addFilter({ name: "Urgent", query: "p1" });
  await workspace.addEntry({ taskId: parent.id, startedAt: clock - 600_000, minutes: 5 });
  const bytes = file(200_003);
  const attachment = await workspace.addAttachment(parent.id, {
    name: "ticket.pdf",
    type: "application/pdf",
    bytes,
  });
  return { project, parent, attachment, bytes: new Uint8Array(bytes) };
}

(SERVER ? describe : describe.skip)("Taskies devices against a real API", () => {
  beforeAll(async () => {
    await Promise.all([loadTestDomain(), loadTestCrypto(), loadTestBackup()]);
    await user(process.env.TASKIES_TEST_SETUP_TOKEN);
  });

  test("a fresh device gets every record and file exactly as they were", async () => {
    const token = await user();
    const one = await Device.open(token);
    const { attachment, bytes } = await fill(one);
    await one.synced();
    const two = await Device.open(token);
    await two.synced();
    expect(two.records()).toEqual(one.records());
    for (const kind of ["tasks", "sections", "labels", "filters", "timeEntries", "attachments"]) {
      expect(two.records()[kind].length, kind).toBeGreaterThan(0);
    }
    expect(await two.bytes(attachment.id)).toEqual(bytes);
  });

  test("offline changes survive a restart and reach the server on reconnect", async () => {
    const { one, two, project, task } = await pair();
    one.network.offline = true;
    await one.workspace.updateTask(task.id, { title: "Prune all roses" });
    const added = await one.workspace.addTask({ projectId: project.id, title: "Rake leaves" });
    const attachment = await one.workspace.addAttachment(added.id, {
      name: "map.png",
      type: "image/png",
      bytes: file(5_000),
    });
    await one.fails("offline");
    await one.restart();
    await one.fails("offline");
    one.network.offline = false;
    await one.synced();
    await two.synced();
    expect(two.records()).toEqual(one.records());
    expect(two.task(task.id)?.title).toBe("Prune all roses");
    expect(await two.bytes(attachment.id)).toEqual(new Uint8Array(file(5_000)));
  });

  test("a push whose answer was lost is retried without a duplicate or a lost edit", async () => {
    const { one, two, project, task } = await pair();
    await one.workspace.updateTask(task.id, { notes: "By the fence" });
    await one.workspace.addTask({ projectId: project.id, title: "Rake leaves" });
    one.network.lose = (url, init) =>
      url.endsWith("/sync") && String(init?.body).includes("Rake leaves");
    await one.fails("offline");
    // Another edit before the retry must not lose to the server's copy of the first try.
    await one.workspace.updateTask(task.id, { notes: "By the old fence" });
    await one.restart();
    await one.synced();
    await two.synced();
    expect(two.records()).toEqual(one.records());
    expect(two.records().tasks).toHaveLength(2);
    expect(two.task(task.id)?.notes).toBe("By the old fence");
  });

  test("a file whose upload answer was lost is sent again", async () => {
    const { one, two, task } = await pair();
    const { id } = await one.workspace.addAttachment(task.id, {
      name: "plan.txt",
      type: "text/plain",
      bytes: file(3_000),
    });
    one.network.lose = (_, init) => init?.method === "PUT";
    await one.sync.runAll(true);
    expect(one.status.status).toBe("offline");
    await one.restart();
    await one.synced();
    await two.synced();
    expect(await two.bytes(id)).toEqual(new Uint8Array(file(3_000)));
  });

  test("the later edit wins whichever device syncs first", async () => {
    for (const laterFirst of [false, true]) {
      const { one, two, task } = await pair();
      await one.workspace.updateTask(task.id, { title: "Earlier" });
      await two.workspace.updateTask(task.id, { title: "Later" });
      const order = laterFirst ? [two, one] : [one, two];
      for (const device of [...order, ...order]) await device.synced();
      expect(one.task(task.id)?.title).toBe("Later");
      expect(two.records()).toEqual(one.records());
    }
  });

  test("edits of different records on two devices are all kept", async () => {
    const { one, two, project, task } = await pair();
    await one.workspace.updateTask(task.id, { title: "Prune all roses" });
    await two.workspace.renameProject(project.id, "Back garden");
    await two.workspace.addTask({ projectId: project.id, title: "Rake leaves" });
    for (const device of [one, two, one]) await device.synced();
    expect(two.records()).toEqual(one.records());
    expect(one.task(task.id)?.title).toBe("Prune all roses");
    expect(one.workspace.project(project.id)?.name).toBe("Back garden");
    expect(one.records().tasks).toHaveLength(2);
  });

  test("the later of a delete and an edit wins on both devices", async () => {
    for (const editLater of [false, true]) {
      const { one, two, task } = await pair();
      const edit = () => two.workspace.updateTask(task.id, { title: "Still needed" });
      if (!editLater) await edit();
      await one.workspace.deleteTask(task.id);
      if (editLater) await edit();
      for (const device of [one, two, one]) await device.synced();
      expect(one.task(task.id)?.title).toBe(editLater ? "Still needed" : undefined);
      expect(two.records()).toEqual(one.records());
    }
  });

  // #227: both sync orders, without and with end-to-end encryption.
  const CASES = [false, true].flatMap((sealed) =>
    [false, true].map((editFirst) => ({
      sealed,
      editFirst,
      label: `${editFirst ? "edit" : "deletion"} synced first${sealed ? ", encrypted" : ""}`,
    }))
  );
  /** Deriving a key from the passphrase takes a device about a second. */
  const SLOW = 30_000;

  /** Two devices, unlocked when `sealed`; `settle` syncs them in the case's order until quiet. */
  async function rivals({ sealed, editFirst }: (typeof CASES)[number]) {
    const shared = await pair();
    const { one, two } = shared;
    if (sealed) {
      await one.sync.enableEncryption(
        one.account,
        await one.sync.prepareEncryption(one.account, PASSPHRASE)
      );
      await one.synced();
      await two.sync.runAll(true);
      await two.sync.unlock(two.account, PASSPHRASE);
      await two.synced();
    }
    const settle = async () => {
      for (const device of editFirst ? [two, one, two, one] : [one, two, one]) {
        await device.synced();
      }
      expect(two.records()).toEqual(one.records());
      const fresh = await Device.open(shared.token);
      if (sealed) await fresh.sync.unlock(fresh.account, PASSPHRASE);
      await fresh.synced();
      expect(fresh.records()).toEqual(one.records());
    };
    return { ...shared, settle };
  }

  test.each(CASES)(
    "a task edited after its project was deleted comes back with the project: $label",
    async (each) => {
      const { one, two, project, task, settle } = await rivals(each);
      const section = await one.workspace.addSection(project.id, "Roses");
      await one.workspace.moveTask(task.id, { projectId: project.id, sectionId: section.id });
      await one.workspace.addTask({ projectId: project.id, title: "Rake leaves" });
      await one.synced();
      await two.synced();
      await one.workspace.deleteProject(project.id);
      await two.workspace.updateTask(task.id, { title: "Still needed" });
      await settle();
      expect(one.task(task.id)?.title).toBe("Still needed");
      expect(one.workspace.project(project.id)).toMatchObject({
        name: "Garden",
        account: one.account,
      });
      expect(one.records().sections).toHaveLength(1);
      expect(one.records().tasks).toHaveLength(1);
    },
    SLOW
  );

  test.each(CASES)(
    "a task edited after it was deleted comes back with its time and files: $label",
    async (each) => {
      const { one, two, task, settle } = await rivals(each);
      const entry = await one.workspace.addEntry({
        taskId: task.id,
        startedAt: clock - 600_000,
        minutes: 5,
      });
      const bytes = file(3_000);
      const { id } = await one.workspace.addAttachment(task.id, {
        name: "plan.txt",
        type: "text/plain",
        bytes,
      });
      await one.synced();
      await two.synced();
      await one.workspace.deleteTask(task.id);
      await two.workspace.updateTask(task.id, { title: "Still needed" });
      await settle();
      expect(one.task(task.id)?.title).toBe("Still needed");
      expect(one.records().timeEntries).toMatchObject([{ id: entry.id, taskId: task.id }]);
      expect(one.records().attachments).toMatchObject([{ id, taskId: task.id }]);
      expect(await two.bytes(id)).toEqual(new Uint8Array(bytes));
    },
    SLOW
  );

  test.each(CASES)(
    "a subtask edited after its parent was deleted becomes a task of its own: $label",
    async (each) => {
      const { one, two, project, task, settle } = await rivals(each);
      const input = { projectId: project.id, parentId: task.id, title: "Sharpen shears" };
      const subtask = await one.workspace.addTask(input);
      await one.synced();
      await two.synced();
      await one.workspace.deleteTask(task.id);
      await two.workspace.updateTask(subtask.id, { title: "Buy new shears" });
      await settle();
      expect(one.task(task.id)).toBeUndefined();
      expect(one.task(subtask.id)).toMatchObject({ title: "Buy new shears", parentId: null });
    },
    SLOW
  );

  test.each(CASES)(
    "a time entry deleted on purpose stays deleted when its task is edited: $label",
    async (each) => {
      const { one, two, task, settle } = await rivals(each);
      const entry = await one.workspace.addEntry({
        taskId: task.id,
        startedAt: clock - 600_000,
        minutes: 5,
      });
      await one.synced();
      await two.synced();
      await one.workspace.deleteEntry(entry.id);
      await two.workspace.updateTask(task.id, { title: "Still needed" });
      await settle();
      expect(one.records().timeEntries).toEqual([]);
    },
    SLOW
  );

  test("undoing a synced delete brings the task and its file back everywhere", async () => {
    const { token, one, two, task } = await pair();
    const { id } = await one.workspace.addAttachment(task.id, {
      name: "plan.txt",
      type: "text/plain",
      bytes: file(3_000),
    });
    await one.synced();
    const before = one.records();
    await one.workspace.deleteTask(task.id);
    await one.synced();
    await two.synced();
    expect(two.task(task.id)).toBeUndefined();
    // The server cleans up files of deleted attachments (`ATTACHMENTS_GRACE_HOURS`).
    const cleaned = await fetch(`${SERVER}/api/v1/attachments/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(cleaned.status).toBe(204);
    await one.workspace.undo();
    await one.synced();
    await two.synced();
    expect(one.records()).toEqual(before);
    expect(two.records()).toEqual(before);
    const fresh = await Device.open(token);
    await fresh.synced();
    expect(await fresh.bytes(id)).toEqual(new Uint8Array(file(3_000)));
  });

  test("a recurring task completed on two devices keeps one task and one date", async () => {
    const { one, two, project } = await pair();
    const { id } = await one.workspace.addTask({
      projectId: project.id,
      title: "Water plants",
      due: { date: "2026-12-07", time: null },
      recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
    });
    await one.synced();
    await two.synced();
    await one.workspace.toggleTask(id);
    await two.workspace.toggleTask(id);
    const next = one.task(id)?.due;
    expect(next?.date).not.toBe("2026-12-07");
    for (const device of [one, two, one]) await device.synced();
    expect(one.task(id)).toMatchObject({ due: next, completedAt: null });
    expect(two.records()).toEqual(one.records());
    expect(one.records().tasks.filter((row) => row.id === id)).toHaveLength(1);
  });

  test("restoring a backup while syncing returns every device to it", async () => {
    const token = await user();
    const one = await Device.open(token);
    const { project, parent, attachment, bytes } = await fill(one);
    await one.synced();
    const two = await Device.open(token);
    await two.synced();
    const before = one.records();
    const { id, name, mimeType } = attachment;
    const backup = exportBackup(
      one.workspace.snapshot(),
      { app: "test", now: now(), projects: null, attachments: true, password: null },
      [{ id, name, mimeType, bytes }]
    );

    await two.workspace.deleteTask(parent.id);
    const extra = await two.workspace.addTask({ projectId: project.id, title: "After the backup" });
    await two.synced();
    await one.synced();
    expect(one.task(parent.id)).toBeUndefined();

    const opened = openBackup(backup);
    const plan = planImport(opened.data, one.workspace.snapshot(), {
      mode: "replace",
      now: now(),
      inbox: INBOX,
    });
    await one.workspace.importBackup(
      plan.change,
      opened.attachments.map((row) => ({ id: row.id, bytes: row.bytes.slice().buffer }))
    );
    await one.synced();
    await two.synced();
    expect(one.task(extra.id)).toBeUndefined();
    const content = (records: ReturnType<Device["records"]>) =>
      ["tasks", "projects", "attachments"].map((kind) =>
        records[kind].map((row) => ({ ...row, updatedAt: 0 }))
      );
    expect(content(one.records())).toEqual(content(before));
    expect(two.records()).toEqual(one.records());
    const fresh = await Device.open(token);
    await fresh.synced();
    expect(await fresh.bytes(attachment.id)).toEqual(bytes);
  });

  test("two accounts on one device never see each other's records", async () => {
    const [work, home] = [await user(), await user()];
    const device = await Device.open(work);
    const second = await device.sync.addAccount(
      { kind: "taskies", name: "Home", url: SERVER, order: 1 },
      home
    );
    const { workspace, sync } = device;
    const office = await workspace.addProject({ name: "Office", account: device.account });
    const garden = await workspace.addProject({ name: "Garden", account: second.id });
    const report = await workspace.addTask({ projectId: office.id, title: "Report" });
    await workspace.addTask({ projectId: garden.id, title: "Roses" });
    await workspace.addTask({ projectId: INBOX, title: "Only here" });
    await device.synced();
    expect(sync.pending(second.id)).toBe(0);

    const titles = async (token: string) => {
      const fresh = await Device.open(token);
      await fresh.synced();
      return fresh.records().tasks.map((row) => (row as Task).title);
    };
    expect(await titles(work)).toEqual(["Report"]);
    expect(await titles(home)).toEqual(["Roses"]);

    // Moving a project moves its records, and only them.
    await workspace.moveToAccount(office.id, second.id);
    await device.synced();
    expect(await titles(work)).toEqual([]);
    expect((await titles(home)).sort()).toEqual(["Report", "Roses"]);
    expect(device.task(report.id)?.title).toBe("Report");
  });

  test("turning encryption on and off keeps every record and file", async () => {
    const token = await user();
    const one = await Device.open(token);
    const { parent, attachment, bytes } = await fill(one);
    await one.synced();
    const two = await Device.open(token);
    await two.synced();
    const before = one.records();

    // The second device edits offline while the first turns encryption on.
    two.network.offline = true;
    await two.workspace.updateTask(parent.id, { title: "Book the night train" });
    await one.sync.enableEncryption(
      one.account,
      await one.sync.prepareEncryption(one.account, PASSPHRASE)
    );
    await one.synced();
    expect(one.records()).toEqual(before);

    two.network.offline = false;
    await two.fails("locked");
    await two.sync.unlock(two.account, PASSPHRASE);
    await two.synced();
    await one.synced();
    expect(one.task(parent.id)?.title).toBe("Book the night train");
    expect(two.records()).toEqual(one.records());

    const locked = await Device.open(token);
    expect(locked.status.status).toBe("locked");
    expect(locked.records().tasks).toEqual([]);
    await locked.sync.unlock(locked.account, PASSPHRASE);
    await locked.synced();
    expect(locked.records()).toEqual(one.records());
    expect(await locked.bytes(attachment.id)).toEqual(bytes);

    await one.sync.disableEncryption(one.account);
    await one.synced();
    await two.synced();
    expect(two.records()).toEqual(one.records());
    const plain = await Device.open(token);
    await plain.synced();
    expect(plain.records()).toEqual(one.records());
    expect(await plain.bytes(attachment.id)).toEqual(bytes);
  });
});
