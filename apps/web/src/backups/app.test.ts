import { beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import {
  type AppBackupState,
  AppBackups,
  DEFAULTS,
  generatePassword,
  nextSlot,
  SECRET,
} from "@web/backups/app";
import { MemoryShelf, shelfName } from "@web/backups/shelf";
import { MemoryStore } from "@web/store/memory";
import { loadTestBackup, loadTestDomain } from "@web/testing/domain";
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

beforeEach(async () => {
  store = new MemoryStore();
  workspace = await Workspace.open(store);
  shelf = new MemoryShelf();
  clock = MONDAY;
  backups = new AppBackups(
    workspace,
    store,
    shelf,
    new MapStorage(),
    () => clock,
    async () => import("@taskies/wasm/backup")
  );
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
    expect(await backups.password()).toBeUndefined();
    expect(generatePassword()).not.toBe(generatePassword());
  });
});
