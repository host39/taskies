import "fake-indexeddb/auto";
import { beforeAll, beforeEach, describe, expect, rstest, test } from "@rstest/core";
import { loadTestBackup, loadTestDomain } from "@test/domain";
import {
  type AppBackupState,
  AppBackups,
  BackupPasswordRequired,
  DEFAULTS,
  generatePassword,
  nextSlot,
  SECRET,
} from "@web/backups/app";
import { MemoryShelf, shelfName } from "@web/backups/shelf";
import { IndexedDbStore } from "@web/store/indexeddb";
import { MemoryStore } from "@web/store/memory";
import { Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestBackup();
});

class MapStorage {
  readonly items = new Map<string, string>();
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
}

/** Monday 2026-12-07, 10:00 local time. */
const MONDAY = new Date(2026, 11, 7, 10, 0).getTime();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let store: MemoryStore;
let workspace: Workspace;
let shelf: MemoryShelf;
let clock: number;
let backups: AppBackups;

async function loadBackup() {
  const backup = await import("@taskies/wasm/backup");
  return {
    ...backup,
    exportBackup: (...[data, options, files]: Parameters<typeof backup.exportBackup>) =>
      backup.exportBackup(data, { ...options, workFactor: 10 }, files),
  };
}

beforeEach(async () => {
  store = new MemoryStore();
  workspace = await Workspace.open(store);
  shelf = new MemoryShelf();
  clock = MONDAY;
  backups = new AppBackups(workspace, store, shelf, new MapStorage(), () => clock, loadBackup);
});

describe("app backup schedule", () => {
  test("finds the next daily and weekly slot in local time", () => {
    const daily = { ...DEFAULTS, schedule: "daily" as const, minute: 9 * 60 };
    expect(nextSlot(daily, MONDAY)).toBe(MONDAY + DAY - HOUR);
    const weekly = { ...daily, schedule: "weekly" as const, weekday: 2 };
    expect(nextSlot(weekly, MONDAY)).toBe(MONDAY + 2 * DAY - HOUR);
    expect(nextSlot({ ...DEFAULTS, schedule: "off" }, MONDAY)).toBeUndefined();
  });

  test("a missed schedule runs once", async () => {
    await workspace.addTask({ title: "Milk" });
    await backups.configure({ ...DEFAULTS, schedule: "daily", minute: 11 * 60 });
    expect(await backups.tick()).toBe(false);
    // The app was closed for three days.
    clock = MONDAY + 3 * DAY;
    expect(await backups.tick()).toBe(true);
    expect(await backups.tick()).toBe(false);
    expect(await shelf.list()).toHaveLength(1);
    expect(backups.getState().status.nextAt).toBe(MONDAY + 3 * DAY + HOUR);
  });

  test("two tabs keep encrypted settings and write a scheduled slot only once", async () => {
    const queued = new Map<string, Promise<void>>();
    const request = <Result>(name: string, run: () => Promise<Result>) => {
      const job = (queued.get(name) ?? Promise.resolve()).then(run);
      queued.set(
        name,
        job.then(
          () => undefined,
          () => undefined
        )
      );
      return job;
    };
    rstest.stubGlobal("navigator", { locks: { request } });
    try {
      const storage = new MapStorage();
      const one = new AppBackups(workspace, store, shelf, storage, () => clock, loadBackup);
      const two = new AppBackups(workspace, store, shelf, storage, () => clock, loadBackup);
      const writes = rstest.spyOn(shelf, "write");
      await workspace.addTask({ title: "Keep on both tabs" });
      await one.configure({ schedule: "daily", minute: 11 * 60 });
      clock = MONDAY + HOUR;
      const configured = one.configure({ encrypt: true });
      expect(two.getState().settings.encrypt).toBe(false);
      const scheduled = Promise.all([two.tick(), one.tick()]);
      await configured;
      expect(await scheduled).toEqual([true, false]);
      expect(writes).toHaveBeenCalledTimes(1);

      const [archive] = await shelf.list();
      expect(archive?.encrypted).toBe(true);
      const backup = await loadBackup();
      const opened = backup.openBackup(await shelf.read(archive.name), await one.password());
      expect(opened.data.tasks.map(({ title }) => title)).toEqual(["Keep on both tabs"]);
      const fresh = new AppBackups(workspace, store, shelf, storage, () => clock, loadBackup);
      expect(fresh.getState().settings.encrypt).toBe(true);
      expect(fresh.getState().status.nextAt).toBe(MONDAY + HOUR + DAY);
    } finally {
      rstest.unstubAllGlobals();
    }
  });

  test("a stale retention edit keeps encryption and the due slot set by another tab", async () => {
    const storage = new MapStorage();
    const one = new AppBackups(workspace, store, shelf, storage, () => clock, loadBackup);
    const two = new AppBackups(workspace, store, shelf, storage, () => clock, loadBackup);
    await one.configure({ encrypt: true, schedule: "daily", minute: 11 * 60 });
    clock = MONDAY + 2 * HOUR;
    await two.configure({ keep: 3 });
    expect(two.getState()).toMatchObject({
      settings: { encrypt: true, schedule: "daily", keep: 3 },
      status: { nextAt: MONDAY + HOUR },
    });
  });

  test("a storage event shows another tab's settings until the scheduler stops", async () => {
    const events = new EventTarget();
    rstest.stubGlobal("addEventListener", events.addEventListener.bind(events));
    rstest.stubGlobal("removeEventListener", events.removeEventListener.bind(events));
    const storage = new MapStorage();
    const one = new AppBackups(workspace, store, shelf, storage, () => clock, loadBackup);
    const two = new AppBackups(workspace, store, shelf, storage, () => clock, loadBackup);
    const changed = rstest.fn();
    const unsubscribe = two.subscribe(changed);
    const notify = () =>
      events.dispatchEvent(
        Object.assign(new Event("storage"), {
          key: [...storage.items.keys()][0],
          storageArea: storage,
        })
      );
    try {
      two.start();
      await one.configure({ encrypt: true });
      notify();
      expect(two.getState().settings.encrypt).toBe(true);
      expect(changed).toHaveBeenCalledTimes(1);

      two.stop();
      await one.configure({ encrypt: false });
      notify();
      expect(two.getState().settings.encrypt).toBe(true);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      two.stop();
      unsubscribe();
      rstest.unstubAllGlobals();
    }
  });
});

describe("app backups with a background run", () => {
  test("shares the schedule and takes a later outcome", async () => {
    let saved: AppBackupState | undefined;
    const link = {
      load: async () => saved,
      save: async (state: AppBackupState) => {
        saved = state;
      },
    };
    await backups.configure({ ...DEFAULTS, schedule: "daily", minute: 11 * 60 });
    await backups.connect(link);
    expect(saved?.settings.schedule).toBe("daily");

    // The background run wrote a backup while the app was closed.
    clock = MONDAY + 3 * DAY;
    saved = { ...(saved as AppBackupState), status: { lastAt: clock - HOUR, nextAt: 1 } };
    await backups.connect(link);
    const { status } = backups.getState();
    expect(status.lastAt).toBe(clock - HOUR);
    expect(status.nextAt).toBe(nextSlot(backups.getState().settings, clock));
  });

  test("keeps its own outcome when it is the later one", async () => {
    await backups.configure({ ...DEFAULTS, schedule: "daily" });
    await backups.backUp();
    const lastAt = backups.getState().status.lastAt;
    await backups.connect({
      load: async () => ({ settings: DEFAULTS, status: { lastAt: 1 } }),
      save: async () => undefined,
    });
    expect(backups.getState().status.lastAt).toBe(lastAt);
  });
});

describe("app backups", () => {
  test("retention keeps exactly N and never the newest", async () => {
    await workspace.addTask({ title: "Keep my backups" });
    await backups.configure({ ...DEFAULTS, keep: 2 });
    const names: string[] = [];
    for (let step = 0; step < 4; step++) {
      clock = MONDAY + step;
      names.push((await backups.backUp()).name);
    }
    expect((await shelf.list()).map((backup) => backup.name)).toEqual([names[3], names[2]]);
    await backups.configure({ ...DEFAULTS, keep: 1 });
    expect((await shelf.list()).map((backup) => backup.name)).toEqual([names[3]]);
  });

  test("each device rotates only its own backups, even when both write at the same time", async () => {
    const secondStore = new MemoryStore();
    const secondWorkspace = await Workspace.open(secondStore);
    await workspace.addTask({ title: "Device one" });
    await secondWorkspace.addTask({ title: "Device two" });
    const anotherDevice = new AppBackups(
      secondWorkspace,
      secondStore,
      shelf,
      new MapStorage(),
      () => clock,
      loadBackup
    );
    await backups.configure({ ...DEFAULTS, keep: 1 });
    await anotherDevice.configure({ ...DEFAULTS, keep: 1 });
    const [first, second] = await Promise.all([backups.backUp(), anotherDevice.backUp()]);
    expect(first.name).not.toBe(second.name);

    clock += HOUR;
    const newer = await backups.backUp();
    expect((await shelf.list()).map(({ name }) => name)).toEqual([newer.name, second.name]);
  });

  test("empty or far smaller backups cannot rotate out a fuller owned archive", async () => {
    const settings = new MapStorage();
    backups = new AppBackups(workspace, store, shelf, settings, () => clock, loadBackup);
    await backups.configure({ ...DEFAULTS, keep: 1, schedule: "daily" });
    const task = await workspace.addTask({ title: "Keep this attachment" });
    const bytes = crypto.getRandomValues(new Uint8Array(16_384));
    const attachment = await workspace.addAttachment(task.id, {
      name: "original.bin",
      type: "application/octet-stream",
      bytes: bytes.buffer,
    });
    const full = await backups.backUp();
    const emptyStore = new MemoryStore();
    const empty = new AppBackups(
      await Workspace.open(emptyStore),
      emptyStore,
      shelf,
      settings,
      () => clock,
      loadBackup
    );
    clock += DAY;
    expect(await empty.tick()).toBe(true);
    expect(empty.getState().status.error).toContain("no workspace data");
    expect((await shelf.list()).map(({ name }) => name)).toEqual([full.name]);

    await workspace.deleteAttachment(attachment.id);
    const small = await backups.backUp();
    expect(small.size * 2).toBeLessThan(full.size);
    expect((await shelf.list()).map(({ name }) => name)).toEqual([small.name, full.name]);
    await backups.restore(full.name);
    expect(await (await workspace.blob(attachment.id))?.arrayBuffer()).toEqual(bytes.buffer);
  });

  test("restores a backup in replace mode", async () => {
    await workspace.addTask({ title: "Milk" });
    const { name } = await backups.backUp();
    await workspace.addTask({ title: "Bread" });
    await backups.restore(name);
    expect(workspace.snapshot().tasks.map((task) => task.title)).toEqual(["Milk"]);
  });

  test("a damaged backup fails and changes nothing", async () => {
    await workspace.addTask({ title: "Milk" });
    const name = shelfName(MONDAY, false);
    await shelf.write(name, new TextEncoder().encode("not a zip"));
    await expect(backups.restore(name)).rejects.toThrow();
    expect(workspace.snapshot().tasks.map((task) => task.title)).toEqual(["Milk"]);
  });

  test("keeps a failure for the settings page", async () => {
    shelf.write = async () => {
      throw new Error("Storage is full.");
    };
    await expect(backups.backUp()).rejects.toThrow("Storage is full.");
    expect(backups.getState().status).toMatchObject({
      failedAt: MONDAY,
      error: "Storage is full.",
    });
  });

  test("encryption keeps a generated password in the secret store", async () => {
    const password = await backups.configure({ ...DEFAULTS, encrypt: true });
    expect(password).toMatch(/^[A-Za-z2-9]{6}(-[A-Za-z2-9]{6}){3}$/);
    expect(await backups.password()).toBe(password);
    const device = await store.loadDevice();
    expect(device.secrets.map((secret) => secret.id)).toContain(SECRET);
    await backups.configure({ ...DEFAULTS, encrypt: false });
    expect(await backups.password()).toBe(password);
    await expect(backups.configure({ ...DEFAULTS, encrypt: true })).resolves.toBeUndefined();
    expect(await backups.password()).toBe(password);
    expect(generatePassword()).not.toBe(generatePassword());
  });

  test("a second workspace cannot replace the first backup password after both saw an empty store", async () => {
    rstest.stubGlobal("navigator", {});
    const first = await IndexedDbStore.open("concurrent-backup-password");
    const second = await IndexedDbStore.open("concurrent-backup-password");
    let readStarted = () => {};
    let resume = () => {};
    const initialRead = new Promise<void>((resolve) => {
      readStarted = () => resolve();
    });
    const paused = new Promise<void>((resolve) => {
      resume = () => resolve();
    });
    const secondLoad = second.loadDevice.bind(second);
    second.loadDevice = async () => {
      const device = await secondLoad();
      second.loadDevice = secondLoad;
      readStarted();
      await paused;
      return device;
    };

    try {
      const firstWorkspace = await Workspace.open(first);
      await firstWorkspace.addTask({ title: "First encrypted backup" });
      const secondWorkspace = await Workspace.open(second);
      const one = new AppBackups(
        firstWorkspace,
        first,
        shelf,
        new MapStorage(),
        () => clock,
        loadBackup
      );
      const two = new AppBackups(
        secondWorkspace,
        second,
        shelf,
        new MapStorage(),
        () => clock,
        loadBackup
      );
      const settings = { ...DEFAULTS, encrypt: true };
      const later = two.configure(settings);
      await initialRead;
      const password = await one.configure(settings);
      const archive = await one.backUp();
      resume();
      await expect(later).resolves.toBeUndefined();

      expect(await two.password()).toBe(password);
      await secondWorkspace.addTask({ title: "Later local task" });
      await two.restore(archive.name);
      expect(secondWorkspace.snapshot().tasks.map(({ title }) => title)).toEqual([
        "First encrypted backup",
      ]);
    } finally {
      resume();
      first.close();
      second.close();
      rstest.unstubAllGlobals();
    }
  });

  test("restores encrypted tasks and files after disabling encryption and enabling it again", async () => {
    const task = await workspace.addTask({ title: "Archived task" });
    const bytes = new Uint8Array([0, 10, 255]);
    const file = await workspace.addAttachment(task.id, {
      name: "archive.bin",
      type: "application/octet-stream",
      bytes: bytes.buffer,
    });
    await backups.configure({ ...DEFAULTS, encrypt: true });
    const archived = await backups.backUp();
    expect(archived.encrypted).toBe(true);

    await backups.configure({ ...DEFAULTS, encrypt: false });
    await workspace.deleteAttachment(file.id);
    await store.deleteBlobs([file.id]);
    await workspace.addTask({ title: "Created later" });
    clock += HOUR;
    expect((await backups.backUp()).encrypted).toBe(false);
    await backups.configure({ ...DEFAULTS, encrypt: true });

    await backups.restore(archived.name);
    expect(workspace.snapshot().tasks.map((row) => row.title)).toEqual(["Archived task"]);
    expect(workspace.attachment(file.id)?.name).toBe("archive.bin");
    expect(await (await workspace.blob(file.id))?.arrayBuffer()).toEqual(bytes.buffer);
  });

  test("accepts a retained archive's password without changing the saved password", async () => {
    const backup = await import("@taskies/wasm/backup");
    await workspace.addTask({ title: "Older task" });
    const name = shelfName(MONDAY, true);
    await shelf.write(
      name,
      backup.exportBackup(workspace.snapshot(), {
        app: "0.0.0",
        now: MONDAY,
        password: "previous password",
        workFactor: 10,
      })
    );
    await workspace.addTask({ title: "Current task" });
    await expect(backups.restore(name)).rejects.toBeInstanceOf(BackupPasswordRequired);
    const currentPassword = await backups.configure({ ...DEFAULTS, encrypt: true });
    await expect(backups.restore(name)).rejects.toBeInstanceOf(BackupPasswordRequired);
    await expect(backups.restore(name, "wrong password")).rejects.toBeInstanceOf(
      BackupPasswordRequired
    );
    expect(workspace.snapshot().tasks).toHaveLength(2);

    await backups.restore(name, "previous password");
    expect(workspace.snapshot().tasks.map((row) => row.title)).toEqual(["Older task"]);
    expect(await backups.password()).toBe(currentPassword);
  });
});
