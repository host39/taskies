// Opt-in tests of whole Taskies devices (workspace, outbox, engine, adapter) against a real API
// with Postgres (`docs/sync.md`, "Retention and Recovery"). They run only when TASKIES_TEST_URL
// is set; `tests/support/taskies-server.sh` (`make test-sync`) starts a server on a database of
// its own. Every test registers its own user.

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import { apiRoutes, type SyncRequest, syncResponseSchema } from "@taskies/contracts";
import type { Account, Task } from "@taskies/wasm";
import { exportBackup, openBackup, planImport } from "@taskies/wasm/backup";
import { isShared, sealPart } from "@taskies/wasm/crypto";
import { loadTestBackup, loadTestCaldav, loadTestCrypto, loadTestDomain } from "@test/domain";
import { Reminders } from "@web/reminders/reminders";
import { MemoryStore } from "@web/store/memory";
import { KINDS } from "@web/store/types";
import { isStep, register, signedInUser, signIn, wipe } from "@web/sync/auth";
import {
  CaldavAdapter,
  calendarProjects,
  discover,
  readState as readCaldavState,
  startState,
} from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import type { KeyStore } from "@web/sync/keys";
import { listGroupId, Sharing } from "@web/sync/shares";
import { readState, TaskiesAdapter } from "@web/sync/taskies";
import type { Fetch } from "@web/sync/types";
import { INBOX, listData, Workspace } from "@web/workspace/workspace";

const SERVER = process.env.TASKIES_TEST_URL ?? "";
const caldav = [
  process.env.CALDAV_TEST_URL ?? "",
  process.env.CALDAV_TEST_USER ?? "",
  process.env.CALDAV_TEST_PASSWORD ?? "",
] as const;
const PASSPHRASE = "seven quiet otters cross the river";
const NO_SETUP = "";

// One clock for every device, so "later" means later in the test.
let clock = Date.UTC(2026, 11, 7, 9, 0);
const now = () => {
  clock += 1_000;
  return clock;
};

function newName(): string {
  return `sync${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

/** Registers a user and returns the session token. */
async function user(
  setupToken = NO_SETUP,
  username = newName(),
  password: string = crypto.randomUUID()
): Promise<string> {
  const signed = await register(SERVER, { username, displayName: username, password, setupToken });
  wipe(signed);
  return signed.outcome.token;
}

/** The network of one device: `offline` refuses every request, `lose` drops the next answer. */
class Network {
  offline = false;
  /** Lets the matching request reach the server, then loses its answer, once. */
  lose: ((url: string, init?: RequestInit) => boolean) | undefined;
  /** Answers in place of the server, or changes its answer, as a hostile one could. */
  lie:
    | ((url: string, init: RequestInit | undefined, honest: Fetch) => Promise<Response>)
    | undefined;

  readonly fetch: Fetch = async (input, init) => {
    if (this.offline) throw new TypeError("Failed to fetch");
    const response = await (this.lie?.(String(input), init, fetch) ?? fetch(input, init));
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
    public sync: Sync,
    private readonly keys: KeyStore
  ) {}

  /** A new device signed in to the account, after its first sync. */
  static async open(token: string): Promise<Device> {
    const store = new MemoryStore();
    const workspace = await Workspace.open(store, now);
    const network = new Network();
    const secrets = new Map<string, string>();
    const keys: KeyStore = {
      async load(account) {
        return secrets.get(account.id);
      },
      async save(account, key) {
        secrets.set(account.id, key);
      },
      async remove(account) {
        secrets.delete(account.id);
      },
    };
    const sync = await Device.engine(workspace, store, network, keys);
    const device = new Device(store, workspace, sync, keys);
    Object.assign(device, { network });
    const { id } = await device.sync.connectTaskies(
      { name: "Tasks", url: SERVER, order: 0 },
      token
    );
    device.account = id;
    await workspace.setHomeAccount(id);
    return device;
  }

  private static engine(
    workspace: Workspace,
    store: MemoryStore,
    network: Network,
    keys: KeyStore
  ) {
    const adapters = {
      taskies: new TaskiesAdapter(network.fetch),
      caldav: new CaldavAdapter(),
    };
    return Sync.open(workspace, store, adapters, { now, keys });
  }

  /** Closes the app and opens it again on the same storage. */
  async restart(): Promise<void> {
    this.sync.stop();
    this.workspace = await Workspace.open(this.store, now);
    this.sync = await Device.engine(this.workspace, this.store, this.network, this.keys);
  }

  get status() {
    return this.sync.getState().status[this.account];
  }

  /** The account as this device stores it. */
  get row(): Account {
    return this.sync.getState().accounts.find(({ id }) => id === this.account) as Account;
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
    return new Uint8Array(await file.arrayBuffer());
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

const FIXED_REMINDER = { kind: "atDateTime", at: "2027-01-03T08:30:00" } as const;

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
    reminders: [{ kind: "beforeDue", minutes: 30 }, FIXED_REMINDER],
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

/** The devices of an owner and a member who joined the owner's list "Home" with a role. */
async function sharing(role: "editor" | "viewer", password?: string, additionalTasks = 0) {
  const [ownerToken, name] = [await user(), newName()];
  const memberToken = await user(NO_SETUP, name, password);
  const owner = await Device.open(ownerToken);
  const member = await Device.open(memberToken);
  const list = await owner.workspace.addProject({ name: "Home", account: owner.account });
  const label = await owner.workspace.addLabel("private");
  const milk = await owner.workspace.addTask({
    projectId: list.id,
    title: "Milk",
    labels: [label.id],
    reminders: [FIXED_REMINDER],
  });
  for (let index = 0; index < additionalTasks; index++) {
    await owner.workspace.addTask({ projectId: list.id, title: `List task ${index + 1}` });
  }
  await owner.synced();
  const ciphertext = async () =>
    new Map(Array.from(await serverTasks(ownerToken), ([id, row]) => [id, row.data]));
  const before = additionalTasks ? await ciphertext() : undefined;
  const group = await listGroupId(owner.row, list.id);
  if (!group) throw new Error("The shared list has no group.");
  const people = new Sharing(SERVER, ownerToken);
  const own = new Sharing(SERVER, memberToken);
  const { id } = await people.find(list.id, name);
  const ownerGroups = await owner.sync.groups(owner.account);
  await ownerGroups.give(
    group,
    id,
    async (keys) => (await people.invite(list.id, { id, account: name, role, keys })).keys
  );
  const {
    items: [invitation],
  } = await own.invitations();
  expect(invitation).toMatchObject({ list: list.id, role });
  const memberGroups = await member.sync.groups(member.account);
  expect(await memberGroups.invited(invitation)).toBe("Home");
  await own.accept(invitation.id);
  await member.synced();
  if (before) {
    await owner.synced();
    expect(await ciphertext()).toEqual(before);
  }
  const [, joined] = await people.members(list.id);
  return { owner, ownerToken, member, memberToken, list, milk, people, joined, name, group };
}

async function closeToServer({ sync, account }: Device): Promise<void> {
  await sync.replaceKey(account, await sync.prepareKey(account, PASSPHRASE));
}

/** Creates device-only owner and member accounts, both in each of the named lists. */
async function sealed(
  names: string[],
  beforeJoin?: (owner: Device, member: Device, task: string, group: string) => Promise<void>
) {
  const [ownerToken, name] = [await user(), newName()];
  const memberToken = await user(NO_SETUP, name);
  const [owner, member] = [await Device.open(ownerToken), await Device.open(memberToken)];
  for (const device of [owner, member]) {
    await closeToServer(device);
  }
  const [people, own] = [new Sharing(SERVER, ownerToken), new Sharing(SERVER, memberToken)];
  const lists: { list: string; group: string; task: string }[] = [];
  for (const title of names) {
    const { id: list } = await owner.workspace.addProject({ name: title, account: owner.account });
    const { id: task } = await owner.workspace.addTask({ projectId: list, title: `${title} task` });
    await owner.synced();
    const { id } = await people.find(list, name);
    const group = (await listGroupId(owner.row, list)) as string;
    const keys = await owner.sync.groups(owner.account);
    const person = await keys.person(id);
    if (!person) throw new Error("Missing sharing account");
    await keys.accept(person, true);
    await keys.give(
      group,
      id,
      async (change) =>
        (await people.invite(list, { id, account: name, role: "editor", keys: change })).keys
    );
    const {
      items: [invitation],
    } = await own.invitations();
    const reader = await member.sync.groups(member.account);
    const inviter = await reader.person(invitation.owner);
    if (inviter) await reader.accept(inviter, true);
    const other = { ...invitation, owner: id };
    await expect(reader.invited(other)).rejects.toThrow("cannot be read");
    expect(await reader.invited(invitation)).toBe(title);
    await beforeJoin?.(owner, member, task, group);
    await own.accept(invitation.id);
    lists.push({ list, group, task });
  }
  await member.synced();
  return { owner, member, memberToken, lists, people, own, name };
}

// Only taskies-server.sh --restore supplies this temporary directory. The test
// controls timing, while the script owns both disposable databases and the API.
const restoreDir = process.env.TASKIES_TEST_RESTORE_DIR;

async function database(phase: "snapshot" | "restore") {
  const path = `${restoreDir}/${phase}`;
  await writeFile(path, "", { flag: "wx" });
  for (let attempt = 0; attempt < 600; attempt++) {
    if (existsSync(`${path}.ready`)) return;
    await pause(100);
  }
  throw new Error(`The disposable server did not finish the database ${phase}.`);
}

async function serverTasks(token: string) {
  const response = await fetch(`${SERVER}/api/v1/sync`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ cursor: 0 }),
  });
  expect(response.ok).toBe(true);
  const { pull, more } = syncResponseSchema.parse(await response.json());
  expect(more).toBe(false);
  return new Map(pull.filter(({ kind }) => kind === "tasks").map((row) => [row.id, row]));
}

(SERVER ? describe : describe.skip)("Taskies devices against a real API", () => {
  beforeAll(async () => {
    await Promise.all([loadTestDomain(), loadTestCrypto(), loadTestBackup()]);
    await user(process.env.TASKIES_TEST_SETUP_TOKEN);
  });

  test.skipIf(!restoreDir)(
    "a PostgreSQL restore recovers only missing confirmed tasks the device owns",
    async () => {
      const password = crypto.randomUUID();
      const {
        owner,
        member,
        memberToken,
        name: memberName,
        list,
      } = await sharing("editor", password);
      const { workspace, account } = member;
      expect(member.sync.identityName(account)).toBe(memberName);
      const own = await workspace.addProject({ name: "Mine", account });
      const add = (title: string) => workspace.addTask({ projectId: own.id, title });
      const survivor = await add("Original");
      const deleted = await add("Deleted");
      await member.synced();
      await workspace.updateTask(survivor.id, { title: "Surviving edit" });
      await workspace.deleteTask(deleted.id);
      await member.synced();
      const backup = await serverTasks(memberToken);
      expect(backup.get(deleted.id)?.data).toBeNull();
      expect(backup.get(survivor.id)?.data).toBeTruthy();
      await database("snapshot");

      await workspace.undo();
      await workspace.updateTask(survivor.id, { title: "Later edit" });
      const missing = await add("Confirmed after backup");
      const joined = await owner.workspace.addTask({ projectId: list.id, title: "Someone else's" });
      await owner.synced();
      await member.synced();
      const confirmed = await serverTasks(memberToken);
      for (const task of [deleted, missing, joined]) {
        expect(confirmed.get(task.id)?.data).toBeTruthy();
        expect(member.task(task.id)?.title).toBe(task.title);
      }
      expect(readState(member.row.state).ring).toBeTruthy();
      await database("restore");
      await expect(signedInUser(SERVER, memberToken)).rejects.toMatchObject({ status: 401 });
      const signed = await signIn(SERVER, { username: memberName, password });
      wipe(signed);
      if (isStep(signed.outcome)) throw new Error("Unexpected second step after the restore.");
      const restoredToken = signed.outcome.token;
      expect(await serverTasks(restoredToken)).toEqual(backup);

      await member.sync.setSecret(account, restoredToken);
      await member.synced();
      const after = await serverTasks(restoredToken);
      expect(after.get(deleted.id)).toEqual(backup.get(deleted.id));
      expect(after.get(survivor.id)).toEqual(backup.get(survivor.id));
      expect(after.has(joined.id)).toBe(false);
      expect(after.get(missing.id)?.data).toBeTruthy();

      const fresh = await Device.open(restoredToken);
      await fresh.synced();
      expect(fresh.task(missing.id)).toMatchObject({ title: missing.title, projectId: own.id });
      expect(fresh.task(survivor.id)?.title).toBe("Surviving edit");
      expect(fresh.task(deleted.id)).toBeUndefined();
      expect(fresh.task(joined.id)).toBeUndefined();
    },
    180_000
  );

  test("a shared list is the same for its owner and an editor", async () => {
    const { owner, member, list, milk, people, joined } = await sharing("editor", undefined, 24);
    expect(member.task(milk.id)).toMatchObject({ title: "Milk", labels: [] });
    expect(member.task(milk.id)?.reminders ?? []).toEqual([]);
    const eggs = await member.workspace.addTask({ projectId: list.id, title: "Eggs" });
    const brown = await member.workspace.addTask({
      projectId: list.id,
      parentId: eggs.id,
      title: "Brown ones",
    });
    await member.workspace.updateTask(milk.id, { title: "Oat milk" });
    await expect(member.workspace.renameProject(list.id, "Mine")).rejects.toThrow("Only the owner");
    await expect(member.workspace.deleteProject(list.id)).rejects.toThrow("Only the owner");
    await member.synced();
    await owner.synced();
    expect(owner.task(eggs.id)?.title).toBe("Eggs");
    expect(owner.task(brown.id)?.parentId).toBe(eggs.id);
    expect(owner.task(milk.id)).toMatchObject({
      title: "Oat milk",
      labels: milk.labels,
      reminders: [FIXED_REMINDER],
    });

    // A task moved out of the list leaves the other device; one moved in arrives.
    const own = await member.workspace.addProject({ name: "Own", account: member.account });
    await member.workspace.moveTask(eggs.id, { projectId: own.id });
    await member.synced();
    await owner.synced();
    expect(owner.task(eggs.id)).toBeUndefined();
    expect(owner.task(brown.id)).toBeUndefined();
    expect(member.task(brown.id)?.projectId).toBe(own.id);

    // Removed while offline: the edit is refused with a reason, and the list is gone.
    await member.workspace.updateTask(milk.id, { title: "Too late" });
    await people.remove(list.id, joined.id);
    await member.sync.runAll(true);
    expect(member.status).toMatchObject({
      status: "synced",
      message: "This list is no longer shared with you.",
    });
    expect(member.workspace.project(list.id)).toBeUndefined();
    expect(member.task(milk.id)).toBeUndefined();
    expect(member.task(eggs.id)?.projectId).toBe(own.id);
    await owner.synced();
    expect(owner.task(milk.id)?.title).toBe("Oat milk");
  });

  test("a reset removes the old list and a reimport needs a fresh invitation", async () => {
    const { owner, ownerToken, member, memberToken, list, milk, name, group, people } =
      await sharing("editor");
    const backup = exportBackup(
      owner.workspace.snapshot(),
      { app: "test", now: now(), projects: [list.id], attachments: false, password: null },
      []
    );
    const source = listData(openBackup(backup).data, list.id);
    if (!source) throw new Error("The backup does not have the original list.");
    const recipient = new Sharing(SERVER, memberToken);
    expect(await recipient.role(list.id)).toBe("editor");

    const reset = await Device.open(ownerToken);
    await reset.sync.startOver(reset.account);
    await reset.synced();
    expect(await recipient.role(list.id)).toBeUndefined();
    expect((await serverTasks(memberToken)).get(milk.id)?.data).toBeFalsy();
    expect((await serverTasks(ownerToken)).get(milk.id)?.data).toBeFalsy();

    const fresh = await Device.open(ownerToken);
    const copy = await fresh.workspace.importListCopy(source, fresh.account);
    await fresh.synced();
    expect(copy).toMatchObject({ name: list.name, sourceId: list.id });
    expect(copy.id).not.toBe(list.id);
    expect(await recipient.role(copy.id)).toBeUndefined();
    const copyGroup = await listGroupId(fresh.row, copy.id);
    if (!copyGroup) throw new Error("The imported list has no group.");
    expect(copyGroup).not.toBe(group);
    const copiedTask = fresh.workspace
      .snapshot()
      .tasks.find(({ projectId }) => projectId === copy.id);
    expect(copiedTask).toMatchObject({ title: milk.title, sourceId: milk.id });
    expect(copiedTask?.id).not.toBe(milk.id);

    const { id } = await people.find(copy.id, name);
    const keys = await fresh.sync.groups(fresh.account);
    await keys.give(
      copyGroup,
      id,
      async (change) =>
        (await people.invite(copy.id, { id, account: name, role: "editor", keys: change })).keys
    );
    const {
      items: [invitation],
    } = await recipient.invitations();
    expect(invitation.list).toBe(copy.id);
    const reader = await member.sync.groups(member.account);
    expect(await reader.openInvitation(invitation)).toBe(copy.name);
    await recipient.accept(invitation.id);
    await member.synced();
    expect(await recipient.role(list.id)).toBeUndefined();
    expect(await recipient.role(copy.id)).toBe("editor");
    expect(member.workspace.project(list.id)).toBeUndefined();
    expect(member.workspace.project(copy.id)?.sourceId).toBe(list.id);
    expect(
      member.workspace.snapshot().tasks.find(({ projectId }) => projectId === copy.id)
    ).toMatchObject({ title: milk.title, sourceId: milk.id });
  }, 45_000);

  test("enabling E2EE keeps an accepted shared list through an interrupted sync", async () => {
    const { owner, member, list, milk, people, group } = await sharing("editor");
    await owner.synced();
    const before = readState(owner.row.state);
    const members = await people.members(list.id);
    expect(members).toContainEqual(expect.objectContaining({ role: "editor" }));
    expect(before.ring).toBeDefined();
    const replacement = await owner.sync.prepareKey(owner.account, PASSPHRASE);
    expect(readState(owner.row.state).ring).toBe(before.ring);

    let rejectRotation = true;
    let rotated = false;
    owner.network.lie = async (url, init, honest) => {
      const { pathname } = new URL(url);
      if (rejectRotation && pathname === "/api/auth/vault/rotate") {
        return Response.json(
          { code: "STEP_UP_REQUIRED", message: "Confirm your sign-in." },
          {
            status: 403,
          }
        );
      }
      if (rotated && pathname === "/api/auth/sharing/groups") {
        throw new TypeError("Connection interrupted");
      }
      const response = await honest(url, init);
      if (pathname === "/api/auth/vault/rotate" && response.ok) rotated = true;
      return response;
    };
    try {
      await expect(owner.sync.replaceKey(owner.account, replacement)).rejects.toThrow();
      expect(readState(owner.row.state).ring).toBe(before.ring);
      expect(await people.members(list.id)).toEqual(members);

      rejectRotation = false;
      await owner.sync.replaceKey(owner.account, replacement);
      expect(rotated).toBe(true);
      const pending = readState(owner.row.state);
      expect(pending.vault).not.toBe(before.vault);
      expect(pending.ring).toBeDefined();
      expect(pending.ring).not.toBe(before.ring);
      expect(pending.form).not.toBe(pending.vault);
    } finally {
      owner.network.lie = undefined;
    }

    await owner.restart();
    await owner.synced();
    expect((await owner.sync.groups(owner.account)).group(group)?.accepted).toBe(true);
    expect(await people.members(list.id)).toEqual(members);
    await member.synced();
    await member.workspace.updateTask(milk.id, { title: "Editor changed it" });
    await member.synced();
    await owner.synced();
    expect(owner.task(milk.id)?.title).toBe("Editor changed it");
    await owner.workspace.updateTask(milk.id, { title: "Owner changed it" });
    await owner.synced();
    await member.synced();
    expect(member.task(milk.id)?.title).toBe("Owner changed it");
    owner.sync.stop();
    member.sync.stop();
  }, 45_000);

  test("an encrypted list works before comparison and after a member replaces their key", async () => {
    const [ownerToken, name] = [await user(), newName()];
    const memberToken = await user(NO_SETUP, name);
    const [owner, member] = [await Device.open(ownerToken), await Device.open(memberToken)];
    for (const device of [owner, member]) {
      await closeToServer(device);
    }
    const list = await owner.workspace.addProject({ name: "Home", account: owner.account });
    const label = await owner.workspace.addLabel("private");
    const milk = await owner.workspace.addTask({
      projectId: list.id,
      title: "Milk",
      labels: [label.id],
    });
    await owner.synced();
    const [people, own] = [new Sharing(SERVER, ownerToken), new Sharing(SERVER, memberToken)];
    const theirs = await member.sync.groups(member.account);
    const invite = async (id: string) =>
      (await people.invite(list.id, { id, account: name, role: "editor" })).member;
    // The list already has its own key. The invitation says nothing until the member has it.
    const { id } = await people.find(list.id, name);
    const joining = await invite(id);
    const {
      items: [early],
    } = await own.invitations();
    expect(JSON.stringify(early)).not.toContain("Home");
    await expect(own.accept(early.id)).rejects.toThrow("Accept the key of this list first.");
    const group = (await listGroupId(owner.row, list.id)) as string;
    const keys = await owner.sync.groups(owner.account);
    const person = await keys.person(joining.id);
    expect(person).toMatchObject({ code: theirs.code, familiarity: "new" });
    if (!person) throw new Error("Missing sharing account");
    await keys.admit(group, joining.id);
    expect((await keys.person(joining.id))?.familiarity).toBe("accepted");
    expect(await keys.lacking(group, [joining.id])).toEqual([]);

    const {
      items: [invitation],
    } = await own.invitations();
    expect(invitation.name).toBeUndefined();
    expect(JSON.stringify(invitation)).not.toContain("Home");
    const reader = await member.sync.groups(member.account);
    await expect(reader.invited(invitation)).rejects.toMatchObject({ person: invitation.owner });
    const inviter = await reader.person(invitation.owner);
    expect(inviter?.code).toBe(keys.code);
    expect(inviter?.familiarity).toBe("new");
    expect(await reader.openInvitation(invitation)).toBe("Home");
    expect((await reader.person(invitation.owner))?.familiarity).toBe("accepted");
    await own.accept(invitation.id);
    await member.synced();
    expect(member.task(milk.id)).toMatchObject({ title: "Milk", labels: [] });

    // Edits travel both ways, and the owner's private fields survive the member's.
    const eggs = await member.workspace.addTask({ projectId: list.id, title: "Eggs" });
    await member.workspace.updateTask(milk.id, { title: "Oat milk" });
    await member.synced();
    await owner.synced();
    expect(owner.task(eggs.id)?.title).toBe("Eggs");
    expect(owner.task(milk.id)).toMatchObject({ title: "Oat milk", labels: milk.labels });

    // Another device of the owner finds the list's key by itself.
    const second = await Device.open(ownerToken);
    await second.sync.unlock(second.account, PASSPHRASE);
    await second.synced();
    expect(second.records()).toEqual(owner.records());

    await keys.accept(person, true);
    if (inviter) await reader.accept(inviter, true);
    expect((await keys.person(joining.id))?.familiarity).toBe("verified");
    expect((await reader.person(invitation.owner))?.familiarity).toBe("verified");

    const repairDevice = await Device.open(memberToken);
    repairDevice.network.lie = async (url, init, honest) => {
      const response = await honest(url, init);
      if (!url.endsWith(apiRoutes.sync)) return response;
      const body = syncResponseSchema.parse(await response.json());
      body.pull = body.pull.filter(({ id }) => id !== milk.id && id !== eggs.id);
      return Response.json(body);
    };
    await repairDevice.sync.unlock(repairDevice.account, PASSPHRASE);
    expect(repairDevice.workspace.project(list.id)?.name).toBe("Home");
    expect(repairDevice.task(milk.id)).toBeUndefined();
    expect(repairDevice.task(eggs.id)).toBeUndefined();
    const approved = await owner.sync.checkListCache(owner.account, list.id, { kind: "approve" });
    if (!approved.checkpoint) throw new Error("Missing approved checkpoint");

    repairDevice.network.lie = async (url, init, honest) => {
      const response = await honest(url, init);
      if (!url.endsWith(apiRoutes.listInventory(group))) return response;
      const body = await response.json();
      body.data.records = body.data.records.filter(({ id }: { id: string }) => id !== eggs.id);
      return Response.json(body);
    };
    try {
      await expect(
        repairDevice.sync.checkListCache(repairDevice.account, list.id, {
          kind: "apply",
          text: approved.checkpoint,
        })
      ).rejects.toThrow();
      expect(repairDevice.task(milk.id)).toBeUndefined();
      expect(repairDevice.task(eggs.id)).toBeUndefined();
    } finally {
      repairDevice.network.lie = undefined;
    }
    await expect(
      repairDevice.sync.checkListCache(repairDevice.account, list.id, {
        kind: "apply",
        text: approved.checkpoint,
      })
    ).resolves.toMatchObject({ count: 2 });
    expect(repairDevice.task(milk.id)).toMatchObject({ title: "Oat milk", labels: [] });
    expect(repairDevice.task(eggs.id)?.title).toBe("Eggs");
    await repairDevice.workspace.applyRemote({ tasks: { delete: [eggs.id] } });
    await expect(
      repairDevice.sync.checkListCache(repairDevice.account, list.id, { kind: "repair" })
    ).resolves.toMatchObject({ count: 1 });
    expect(repairDevice.task(eggs.id)?.title).toBe("Eggs");
    expect(repairDevice.sync.pending(repairDevice.account)).toBe(0);
    repairDevice.sync.stop();
    const next = await member.sync.prepareKey(member.account, "another passphrase for all");
    await member.sync.replaceKey(member.account, next);
    await owner.synced();
    const renewed = await owner.sync.groups(owner.account);
    expect(await renewed.lacking(group, [joining.id])).toEqual([]);
    const changed = await renewed.person(joining.id);
    expect(changed?.familiarity).toBe("accepted");
    expect(changed?.code).toBe((await member.sync.groups(member.account)).code);
    expect(owner.status.sharing?.notices).toContainEqual({
      account: joining.id,
      code: changed?.code,
      change: "not_confirmed",
      held: false,
    });
    await owner.workspace.updateTask(milk.id, { title: "Rice milk" });
    await owner.synced();
    await member.synced();
    expect(member.task(milk.id)?.title).toBe("Rice milk");

    // The owner's old key signed the group's new one, so the member reads on.
    const replaced = await owner.sync.prepareKey(owner.account, "another passphrase for all");
    await owner.sync.replaceKey(owner.account, replaced);
    await owner.workspace.updateTask(milk.id, { title: "Hemp milk" });
    await owner.synced();
    expect((await owner.sync.groups(owner.account)).code).not.toBe(inviter?.code);
    await member.synced();
    expect(member.task(milk.id)?.title).toBe("Hemp milk");
    await second.sync.runAll(true);
    await second.sync.unlock(second.account, "another passphrase for all");
    await second.synced();
    expect(second.records()).toEqual(owner.records());

    const before = await owner.sync.groups(owner.account);
    const oldKey = before.writing(group).kid;
    await before.take(
      group,
      joining.id,
      async (keys) => (await people.remove(list.id, joining.id, keys)).keys
    );
    const after = await owner.sync.groups(owner.account);
    expect(after.group(group)?.people).toHaveLength(1);
    expect(after.writing(group).kid).not.toBe(oldKey);
    await owner.workspace.updateTask(milk.id, { title: "Soy milk" });
    await owner.synced();
    await member.synced();
    expect(member.task(milk.id)).toBeUndefined();
    await second.synced();
    expect(second.task(milk.id)?.title).toBe("Soy milk");

    // Letting the server open the account keeps the group and its records.
    await second.sync.openToServer(second.account);
    await second.synced();
    const fresh = await Device.open(ownerToken);
    await fresh.synced();
    await expect(listGroupId(fresh.row, list.id)).resolves.toBe(group);
    expect(fresh.records()).toEqual(second.records());
  }, 40_000);

  test("restoring an account leaves a joined list under its confirmed key", async () => {
    const { owner, member, lists } = await sealed(["Home"]);
    const [{ group, task }] = lists;
    const previousKey = (await member.sync.groups(member.account)).writing(group).kid;
    const pulls: ReturnType<typeof syncResponseSchema.parse>["pull"] = [];
    member.network.lie = async (url, init, honest) => {
      const response = await honest(url, init);
      if (!url.endsWith("/api/v1/sync") || !response.ok) return response;
      const answer = syncResponseSchema.parse(await response.clone().json());
      pulls.push(...answer.pull);
      return response;
    };
    await member.sync.readRestored(member.account);
    member.network.lie = undefined;
    const historical = pulls.find((row) => row.kind === "tasks" && row.id === task);
    if (!historical) throw new Error("Missing historical task from the shared list.");

    await owner.sync.replaceKey(
      owner.account,
      await owner.sync.prepareKey(owner.account, "next account passphrase")
    );
    await owner.workspace.updateTask(task, { title: "Current task" });
    await owner.synced();
    await member.synced();
    await member.synced();
    expect(readState(member.row.state).ring).toBeTruthy();
    expect((await member.sync.groups(member.account)).writing(group).kid).not.toBe(previousKey);
    expect(member.task(task)?.title).toBe("Current task");

    let replayed = false;
    member.network.lie = async (url, init, honest) => {
      const response = await honest(url, init);
      if (replayed || !url.endsWith("/api/v1/sync") || !response.ok) return response;
      const answer = syncResponseSchema.parse(await response.json());
      const seq = answer.cursor + 1;
      replayed = true;
      return Response.json({
        ...answer,
        cursor: seq,
        pull: [...answer.pull, { ...historical, seq }],
      });
    };

    await member.sync.readRestored(member.account);
    expect(replayed).toBe(true);
    expect(member.task(task)?.title).toBe("Current task");
    expect(member.status.message).toContain("under a key that was replaced was refused");
    expect(member.sync.pending(member.account)).toBe(0);
    expect(readState(member.row.state)).not.toHaveProperty("restored");
  }, 40_000);

  test("removing a member from three lists renews their keys in one request", async () => {
    const { owner, member, lists, people } = await sealed(["Home", "Work", "Travel"]);
    const previous = await owner.sync.groups(owner.account);
    const kids = new Map(lists.map(({ group }) => [group, previous.writing(group).kid]));
    const memberId = (await member.sync.groups(member.account)).user;
    for (const { list, task } of lists) {
      expect(member.task(task)).toBeDefined();
      await people.remove(list, memberId);
    }

    let changes = 0;
    owner.network.lie = async (url, init, honest) => {
      if (url.endsWith(apiRoutes.cleanListKeys) && init?.method === "POST") changes++;
      return honest(url, init);
    };
    await owner.synced();
    owner.network.lie = undefined;
    expect(changes).toBe(1);

    const renewed = await owner.sync.groups(owner.account);
    const tasks = [];
    for (const { list, group } of lists) {
      expect(renewed.writing(group).kid).not.toBe(kids.get(group));
      tasks.push(await owner.workspace.addTask({ projectId: list, title: "After removal" }));
    }
    await owner.synced();
    await member.synced();
    for (const { id } of tasks) {
      expect(owner.task(id)?.title).toBe("After removal");
      expect(member.task(id)).toBeUndefined();
    }
  }, 90_000);

  test("a renewed invitation survives delayed list key cleanup", async () => {
    const { owner, ownerToken, member, memberToken, list, milk, joined, name, group } =
      await sharing("editor");
    const otherOwner = await Device.open(ownerToken);
    const previousKey = (await owner.sync.groups(owner.account)).writing(group).kid;
    const own = new Sharing(SERVER, memberToken);
    await own.remove(list.id, joined.id);

    let markReached: () => void = () => undefined;
    let resume: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      markReached = resolve;
    });
    const delayed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let response: number | undefined;
    owner.network.lie = async (url, init, honest) => {
      if (!url.endsWith(apiRoutes.cleanListKeys) || init?.method !== "POST")
        return honest(url, init);
      markReached();
      await delayed;
      const answer = await honest(url, init);
      response = answer.status;
      return answer;
    };

    const cleanup = owner.synced();
    try {
      await Promise.race([
        reached,
        cleanup.then(() => {
          throw new Error("The owner did not send the list key cleanup.");
        }),
      ]);
      const inviting = new Sharing(SERVER, ownerToken, otherOwner.network.fetch);
      const { id } = await inviting.find(list.id, name);
      const keys = await otherOwner.sync.groups(otherOwner.account);
      await keys.give(group, id, async (keys) => {
        expect(keys).toBeUndefined();
        return (await inviting.invite(list.id, { id, account: name, role: "editor", keys })).keys;
      });
    } finally {
      resume();
      await cleanup;
      owner.network.lie = undefined;
    }

    expect(response).toBe(409);
    expect((await owner.sync.groups(owner.account)).writing(group).kid).toBe(previousKey);
    const {
      items: [invitation],
    } = await own.invitations();
    expect(invitation).toMatchObject({ list: list.id, role: "editor" });
    const reader = await member.sync.groups(member.account);
    expect(await reader.invited(invitation)).toBe("Home");
    await own.accept(invitation.id);
    await member.synced();
    expect(member.task(milk.id)?.title).toBe("Milk");
    await owner.synced();
    await member.synced();
    expect(member.task(milk.id)?.title).toBe("Milk");
  }, 90_000);

  test("a pending invitation does not mark unread list records", async () => {
    const { member, lists } = await sealed(["Home"], async (owner, invited, task, group) => {
      const previous = (await owner.sync.groups(owner.account)).writing(group).kid;
      await invited.synced();
      await owner.sync.replaceKey(
        owner.account,
        await owner.sync.prepareKey(owner.account, "next account passphrase")
      );
      await owner.synced();
      expect((await owner.sync.groups(owner.account)).writing(group).kid).not.toBe(previous);
      await invited.synced();
      expect(invited.task(task)).toBeUndefined();
    });

    expect(member.task(lists[0].task)?.title).toBe("Home task");
  }, 70_000);

  test("a shared list only uses the key it came with, whatever the server says", async () => {
    const { owner, member, lists } = await sealed(["Home", "Work"]);
    const [home, work] = lists;

    // The server points Home at the key of Work, which other people may have.
    const pushed: string[] = [];
    member.network.lie = async (url, init, honest) => {
      const response = await honest(url, init);
      if (!url.endsWith("/api/v1/sync")) return response;
      pushed.push(String(init?.body));
      const answer = await response.json();
      for (const share of answer.shares ?? []) if (share.id === home.list) share.group = work.group;
      return Response.json(answer);
    };
    await member.workspace.updateTask(home.task, { title: "Still for Home" });
    await member.sync.runAll(true);
    await member.workspace.updateTask(home.task, { title: "Still for Home, again" });
    await member.sync.runAll(true);
    expect(member.status.message).toContain("another key");
    const groups = pushed.flatMap((body) =>
      (JSON.parse(body).push ?? []).map((change: { data: { group: string } }) => change.data.group)
    );
    expect(groups).toEqual([home.group, home.group]);
    member.network.lie = undefined;
    await member.synced();

    // Somebody with the key of Work writes a task for Home, and the server passes it on.
    const keys = await member.sync.groups(member.account);
    const forged = { ...member.task(home.task), title: "Forged" };
    const data = {
      list: home.list,
      group: work.group,
      shared: sealPart(keys.writing(work.group), "shared", "tasks", home.task, forged),
    };
    await owner.synced();
    for (const device of [owner, member]) {
      device.network.lie = async (url, init, honest) => {
        const response = await honest(url, init);
        if (!url.endsWith("/api/v1/sync")) return response;
        const answer = await response.json();
        const row = {
          kind: "tasks",
          id: home.task,
          data,
          updatedAt: now(),
          seq: answer.cursor + 1,
        };
        return Response.json({ ...answer, cursor: row.seq, pull: [...answer.pull, row] });
      };
      await device.sync.runAll(true);
      expect(device.task(home.task)?.title).toBe("Still for Home, again");
      expect(device.status.message).toContain("does not belong to its shared list");
    }
  }, 40_000);

  test("a server without a sharing key does not make a device forget whom it accepted", async () => {
    const { owner, member } = await sealed(["Home"]);
    const saved: string[] = [];
    let honest = false;
    member.network.lie = async (url, init, real) => {
      if (honest || !url.endsWith("/api/auth/sharing")) return real(url, init);
      if (init?.method === "PUT") saved.push(String(init.body));
      return Response.json({ error: "none", code: "NOT_FOUND" }, { status: 404 });
    };
    // Also not after the account got a new key, under which this device saw no sharing key.
    const next = await member.sync.prepareKey(member.account, "another passphrase for all");
    await member.sync.replaceKey(member.account, next);
    await member.sync.runAll(true);
    await member.restart();
    await member.sync.runAll(true);
    expect(saved).toEqual([]);
    await expect(member.sync.groups(member.account)).rejects.toThrow("sharing keys on the server");

    honest = true;
    await member.synced();
    const keys = await member.sync.groups(member.account);
    const person = await keys.person((await owner.sync.groups(owner.account)).user);
    expect(person?.familiarity).toBe("verified");
  }, 40_000);

  test("a member who left the RSAuth group must allow readmission to the list", async () => {
    const { owner, member, memberToken, lists, people, own, name } = await sealed(["Home"]);
    const [{ list, group, task }] = lists;
    // Leaving the list and replacing the device-only key requires a new invitation.
    const memberKey = (await member.sync.groups(member.account)).user;
    await own.remove(list, memberKey);
    // The member also leaves the key group, so RSAuth requires consent before readmission.
    const left = await fetch(`${SERVER}/api/auth/sharing/groups/${group}/leave`, {
      method: "POST",
      headers: { authorization: `Bearer ${memberToken}` },
    });
    expect(left.status).toBe(204);
    await owner.synced();
    await closeToServer(member);

    const { id } = await people.find(list, name);
    const { member: joining } = await people.invite(list, { id, account: name, role: "editor" });
    const keys = await owner.sync.groups(owner.account);
    const person = await keys.person(joining.id);
    expect(person?.familiarity).toBe("changed");
    if (person) await keys.accept(person, true);
    await expect(keys.admit(group, joining.id)).rejects.toThrow("choose Allow");
    const before = await member.sync.groups(member.account);
    expect(await before.has(group)).toBe(false);
    await before.rejoin(group);
    await keys.admit(group, joining.id);

    const reader = await member.sync.groups(member.account);
    const {
      items: [invitation],
    } = await own.invitations();
    const inviter = await reader.person(invitation.owner);
    if (inviter) await reader.accept(inviter, true);
    expect(await reader.invited(invitation)).toBe("Home");
    await own.accept(invitation.id);
    await member.synced();
    expect(member.task(task)?.title).toBe("Home task");
  }, 40_000);

  test("a viewer's device changes nothing in a shared list", async () => {
    const { owner, member, list, milk, people, joined } = await sharing("viewer");
    const { workspace } = member;
    const own = await workspace.addTask({ projectId: INBOX, title: "Mine" });
    for (const change of [
      () => workspace.addTask({ projectId: list.id, title: "No" }),
      () => workspace.updateTask(milk.id, { title: "No" }),
      () => workspace.toggleTask(milk.id),
      () => workspace.deleteTask(milk.id),
      () => workspace.moveTask(milk.id, { projectId: INBOX }),
      () => workspace.moveTask(own.id, { projectId: list.id }),
      () => workspace.addSection(list.id, "No"),
    ]) {
      await expect(change()).rejects.toThrow("You can only view this list.");
    }
    await member.synced();

    // Made a viewer while offline: the edit made as an editor is taken back.
    const { id } = joined;
    await people.setRole(list.id, id, { role: "editor" });
    await member.synced();
    await workspace.updateTask(milk.id, { title: "Yes" });
    await member.synced();
    await workspace.updateTask(milk.id, { title: "Late" });
    await people.setRole(list.id, id, { role: "viewer" });
    await member.sync.runAll(true);
    expect(member.status.message).toBe("You can only view this list.");
    expect(member.task(milk.id)?.title).toBe("Yes");
    await owner.synced();
    expect(owner.task(milk.id)?.title).toBe("Yes");
  });

  test("the owner and a member on one device keep one copy of the list", async () => {
    const { owner: device, ownerToken, memberToken, list, milk } = await sharing("viewer");
    await device.synced();
    await device.sync.addAccount(
      { kind: "taskies", name: "Other", url: SERVER, order: 1 },
      memberToken
    );
    await device.synced();
    expect(device.workspace.project(list.id)?.account).toBe(device.account);
    await device.workspace.updateTask(milk.id, { title: "Oat milk" });
    await device.synced();
    expect(device.task(milk.id)?.title).toBe("Oat milk");
    const fresh = await Device.open(ownerToken);
    await fresh.synced();
    expect(fresh.task(milk.id)?.title).toBe("Oat milk");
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

  test.skipIf(!caldav.every(Boolean))(
    "keeps a managed Taskies edit queued through reopening while CalDAV syncs independently",
    async () => {
      await loadTestCaldav();
      const [url, username, password] = caldav;
      const token = await user();
      const one = await Device.open(token);
      const taskiesList = await one.workspace.addProject({
        name: "Managed Tasks",
        account: one.account,
      });
      const original = {
        title: "Prepare the spring itinerary",
        notes: "Meet at the first entrance.",
        due: { date: "2026-12-22", time: "10:15:00" },
        recurrence: { rule: "FREQ=WEEKLY", fromCompletion: false },
        priority: 1,
      };
      const task = await one.workspace.addTask({ ...original, projectId: taskiesList.id });
      await one.synced();
      expect(one.sync.encryption(one.account)).toEqual({
        access: "server",
        unlocked: true,
        pending: false,
      });

      const input = { kind: "caldav", name: "Calendar", url, username, order: 1 } as const;
      const { home } = await discover(...caldav);
      const calendarAccount = await one.sync.addAccount(input, password, startState([], home));
      const calendar = await one.workspace.addProject({
        name: `Managed Mix ${crypto.randomUUID()}`,
        account: calendarAccount.id,
      });
      await one.sync.runAccount(calendarAccount.id, true);
      const href = readCaldavState(one.sync.account(calendarAccount.id)?.state).calendars.find(
        (item) => item.projectId === calendar.id
      )?.state.href;
      if (!href) throw new Error("The CalDAV account did not create its calendar.");

      try {
        one.network.offline = true;
        const notes = "Use the east entrance.\nBring the café vouchers.";
        await one.workspace.updateTask(task.id, { notes });
        const queued = await one.workspace.addTask({
          title: "Confirm the return ticket",
          projectId: taskiesList.id,
        });
        const healthy = { title: "Call the organizer", notes: "CalDAV can still write." };
        await one.workspace.addTask({ ...healthy, projectId: calendar.id });
        await one.fails("offline");
        expect(one.sync.pending(one.account)).toBe(2);
        expect(one.sync.getState().status[calendarAccount.id]?.status).toBe("synced");
        expect(one.sync.pending(calendarAccount.id)).toBe(0);

        const { calendars } = await discover(...caldav);
        const [picked] = calendarProjects(
          calendars.filter((item) => item.href === href),
          [],
          now(),
          () => crypto.randomUUID()
        );
        if (!picked) throw new Error("The CalDAV reader did not find the calendar.");
        const calendarStore = new MemoryStore();
        const calendarReader = await Workspace.open(calendarStore, now);
        const reader = await Sync.open(calendarReader, calendarStore, {
          caldav: new CaldavAdapter(),
        });
        const remoteAccount = await reader.addAccount(
          input,
          password,
          startState([{ calendar: picked.calendar, projectId: picked.project.id }], home),
          { projects: { put: [picked.project] } }
        );
        expect(reader.getState().status[remoteAccount.id]?.status).toBe("synced");
        expect(calendarReader.snapshot().tasks).toMatchObject([
          { ...healthy, projectId: picked.project.id },
        ]);

        await one.restart();
        await one.fails("offline");
        expect(one.sync.pending(one.account)).toBe(2);
        expect(one.task(task.id)).toMatchObject({ ...original, notes });
        expect(one.task(queued.id)?.title).toBe(queued.title);
        expect(one.sync.getState().status[calendarAccount.id]?.status).toBe("synced");

        const writes: NonNullable<SyncRequest["push"]> = [];
        one.network.lie = async (target, request, send) => {
          const response = await send(target, request);
          if (response.ok && target.endsWith("/sync") && typeof request?.body === "string") {
            const { push } = JSON.parse(request.body) as SyncRequest;
            writes.push(...(push ?? []).filter(({ kind }) => kind === "tasks"));
          }
          return response;
        };
        one.network.offline = false;
        await one.synced();
        expect(writes.map(({ id }) => id).sort()).toEqual([task.id, queued.id].sort());
        expect(writes.every(({ data }) => isShared(data) && data.list === taskiesList.id)).toBe(
          true
        );
        expect(JSON.stringify(writes)).not.toContain(JSON.stringify(notes));
        expect(JSON.stringify(writes)).not.toContain(queued.title);

        const fresh = await Device.open(token);
        await fresh.synced();
        expect(fresh.sync.encryption(fresh.account).access).toBe("server");
        expect(fresh.task(task.id)).toMatchObject({ ...original, notes });
        expect(fresh.task(queued.id)?.title).toBe(queued.title);
        expect(fresh.workspace.snapshot().tasks).toHaveLength(2);
        expect(fresh.workspace.project(calendar.id)).toBeUndefined();
      } finally {
        await fetch(new URL(href, url), {
          method: "DELETE",
          headers: { authorization: `Basic ${btoa(`${username}:${password}`)}` },
        });
      }
    },
    60_000
  );

  test("a push whose answer was lost is retried without a duplicate or a lost edit", async () => {
    const { one, two, project, task } = await pair();
    await one.workspace.updateTask(task.id, { notes: "By the fence" });
    const added = await one.workspace.addTask({ projectId: project.id, title: "Rake leaves" });
    one.network.lose = (url, init) =>
      url.endsWith("/sync") && String(init?.body).includes(JSON.stringify(added.id));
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
      await closeToServer(one);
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

  test(
    "undoing a synced completion keeps the other device's notes",
    async () => {
      const { one, two, task } = await pair();
      await one.workspace.toggleTask(task.id);
      await one.synced();
      await two.synced();
      expect(two.task(task.id)?.completedAt).not.toBeNull();

      await two.workspace.updateTask(task.id, { notes: "Ask for Kim" });
      await two.synced();
      await one.synced();
      expect(one.task(task.id)?.notes).toBe("Ask for Kim");

      await one.workspace.undo();
      await one.synced();
      await two.synced();
      for (const device of [one, two]) {
        expect(device.task(task.id)).toMatchObject({ completedAt: null, notes: "Ask for Kim" });
      }
    },
    SLOW
  );

  test("synced completion stops only that task's reminders on the other device", async () => {
    const { one, two, project } = await pair();
    const due = { date: "2026-12-10", time: "10:00:00" };
    const first = await one.workspace.addTask({
      projectId: project.id,
      title: "Check the greenhouse",
      due,
      reminders: [{ kind: "atDue" }],
      reminderMode: "nonstop",
    });
    const second = await one.workspace.addTask({
      projectId: project.id,
      title: "Water the seedlings",
      due,
      reminders: [{ kind: "atDue" }],
      reminderMode: "nonstop",
    });
    await one.synced();
    await two.synced();

    let at = new Date(2026, 11, 10, 9, 59).getTime();
    const notifications: string[] = [];
    const sounding = new Set<string>();
    const memory = new Map<string, string>();
    const reminders = new Reminders(
      two.workspace,
      {
        permission: async () => "granted",
        request: async () => "granted",
        show: async ({ task }) => {
          notifications.push(task.id);
        },
        listen: () => () => undefined,
      },
      () => at,
      {
        getItem: (key) => memory.get(key) ?? null,
        setItem: (key, value) => {
          memory.set(key, value);
        },
      },
      {
        start: (id) => {
          sounding.add(id);
        },
        stop: (id) => {
          sounding.delete(id);
        },
      },
      two.sync
    );
    try {
      await reminders.check();
      at += 60_000;
      await reminders.check();
      expect(sounding).toEqual(new Set([first.id, second.id]));
      expect(notifications.sort()).toEqual([first.id, second.id].sort());

      await one.workspace.toggleTask(first.id);
      await one.synced();
      await two.synced();
      expect(two.task(first.id)?.completedAt).toBe(one.task(first.id)?.completedAt);
      expect(two.task(first.id)).toMatchObject({
        title: first.title,
        completedAt: expect.any(Number),
      });
      expect(two.task(second.id)?.completedAt).toBeNull();

      notifications.length = 0;
      at += 60_000;
      await reminders.check();
      expect(sounding).toEqual(new Set([second.id]));
      expect(notifications).toEqual([second.id]);
    } finally {
      reminders.stop();
      one.sync.stop();
      two.sync.stop();
    }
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
    const report = await workspace.addTask({
      projectId: office.id,
      title: "Report",
      notes: "Keep the original notes",
    });
    const bytes = file(200_003);
    await workspace.addAttachment(report.id, {
      name: "report.txt",
      type: "text/plain",
      bytes,
    });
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

    const observers = await Promise.all(
      [false, true].map(async (destinationFirst) => {
        const observer = await Device.open(work);
        const destination = await observer.sync.addAccount(
          { kind: "taskies", name: "Home", url: SERVER, order: 1 },
          home
        );
        await observer.synced();
        expect(observer.task(report.id)?.title).toBe("Report");
        const order = destinationFirst
          ? [destination.id, observer.account]
          : [observer.account, destination.id];
        return { observer, order };
      })
    );

    // Move the project and sync the accounts in both orders on devices that already have it.
    const moved = await workspace.moveToAccount(office.id, second.id);
    await device.synced();
    expect(await titles(work)).toEqual([]);
    expect((await titles(home)).sort()).toEqual(["Report", "Roses"]);
    expect(device.task(report.id)).toBeUndefined();
    expect(device.workspace.snapshot().tasks.find((task) => task.projectId === moved)?.title).toBe(
      "Report"
    );
    for (const { observer, order } of observers) {
      await observer.sync.run(order[0]);
      await observer.restart();
      await observer.sync.run(order[1]);
      const state = observer.workspace.snapshot();
      const movedTasks = state.tasks.filter((task) => task.projectId === moved);
      expect(movedTasks).toHaveLength(1);
      expect(movedTasks[0]).toMatchObject({ title: "Report", notes: "Keep the original notes" });
      expect(observer.task(report.id)).toBeUndefined();
      const attachments = state.attachments.filter((row) => row.taskId === movedTasks[0].id);
      expect(attachments).toHaveLength(1);
      expect(await observer.bytes(attachments[0].id)).toEqual(new Uint8Array(bytes));
    }
  });

  test("switching access in both directions keeps every record and file", async () => {
    const token = await user();
    const one = await Device.open(token);
    const { parent, attachment, bytes } = await fill(one);
    await one.synced();
    const two = await Device.open(token);
    await two.synced();
    const before = one.records();

    // The second device edits offline while the first switches to Only My Devices.
    two.network.offline = true;
    await two.workspace.updateTask(parent.id, { title: "Book the night train" });
    await closeToServer(one);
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

    await one.sync.openToServer(one.account);
    await one.synced();
    // The second device already holds the key that verifies this change.
    await two.synced();
    expect(two.records()).toEqual(one.records());
    const fresh = await Device.open(token);
    await fresh.synced();
    expect(fresh.records()).toEqual(one.records());
    expect(await fresh.bytes(attachment.id)).toEqual(bytes);
  });

  test("a key replaced on one device is finished on another", async () => {
    const token = await user();
    const one = await Device.open(token);
    const { attachment, bytes } = await fill(one);
    await closeToServer(one);
    await one.synced();
    const two = await Device.open(token);
    await two.sync.unlock(two.account, PASSPHRASE);
    await two.synced();

    // The first device goes offline right after it replaced the key; the second one finishes.
    const next = await one.sync.prepareKey(one.account, "another passphrase for all");
    const { network } = one;
    network.lose = (url) => {
      if (url.endsWith("/vault/rotate")) network.offline = true;
      return false;
    };
    await one.sync.replaceKey(one.account, next);
    expect(one.status.status).toBe("offline");
    await two.sync.runAll(true);
    expect(two.status.status).toBe("locked");
    await two.sync.unlock(two.account, "another passphrase for all");
    await two.synced();
    expect(two.sync.encryption(two.account)).toMatchObject({ unlocked: true, pending: false });
    network.offline = false;
    await one.synced();
    expect(one.records()).toEqual(two.records());
    const fresh = await Device.open(token);
    await fresh.sync.unlock(fresh.account, "another passphrase for all");
    await fresh.synced();
    expect(await fresh.bytes(attachment.id)).toEqual(bytes);
    // Several password derivations run serially on the devices in this fixture.
  }, 60_000);
});
