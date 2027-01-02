// IndexedDB store for local-only mode on the web (#10).
//
// Fresh stores use the current schema. A different version stays on disk untouched.

import type {
  Account,
  Attachment,
  Label,
  Project,
  SavedFilter,
  Section,
  Task,
  TimeEntry,
} from "@taskies/wasm";
import { log } from "@web/logging";
import {
  type BlobRow,
  type Change,
  DEVICE_KINDS,
  type Device,
  type DeviceChange,
  emptyDevice,
  emptySnapshot,
  hideCheckpoints,
  KINDS,
  NEW_OUTBOX_VERSION,
  type OutboxEntry,
  type QueueSnapshot,
  type Rows,
  type Secret,
  type Settings,
  type Snapshot,
  STORE_REVISION,
  StaleRecordWrite,
  type Store,
  type SyncDeviceSnapshot,
  type SyncMeta,
  type SyncSnapshot,
  type ViewSetting,
  withoutStoreRevision,
} from "@web/store/types";
import { type DBSchema, type IDBPDatabase, openDB } from "idb";

export const DATABASE = "taskies";

interface Schema extends DBSchema {
  projects: { key: string; value: Project; indexes: { order: number } };
  sections: { key: string; value: Section; indexes: { projectId: string } };
  labels: { key: string; value: Label; indexes: { name: string } };
  filters: { key: string; value: SavedFilter; indexes: { order: number } };
  views: { key: string; value: ViewSetting };
  settings: { key: string; value: Settings };
  timeEntries: { key: string; value: TimeEntry; indexes: { taskId: string; startedAt: number } };
  tasks: {
    key: string;
    value: Task;
    indexes: { projectId: string; dueDate: string; completedAt: number; parentId: string };
  };
  accounts: { key: string; value: Account };
  secrets: { key: string; value: Secret };
  outbox: { key: string; value: OutboxEntry; indexes: { account: string } };
  meta: { key: string; value: SyncMeta };
  attachments: { key: string; value: Attachment; indexes: { taskId: string } };
  blobs: { key: string; value: BlobRow };
}

type Name = (typeof KINDS)[number] | (typeof DEVICE_KINDS)[number];

const NAMES: Name[] = [...KINDS, ...DEVICE_KINDS];

async function nextRevision(marker: SyncMeta | undefined, outbox: () => Promise<OutboxEntry[]>) {
  const existing =
    marker?.seq ?? (await outbox()).reduce((latest, row) => Math.max(latest, row.version), 0);
  return Math.max(Date.now(), existing + 1);
}

export const VERSION = 7;

async function verifyRows(
  expected: Rows<{ id: string }>,
  read: (id: string) => Promise<{ id: string } | undefined>
) {
  const matches = await Promise.all([
    ...(expected.put ?? []).map(
      async (row) => JSON.stringify(await read(row.id)) === JSON.stringify(row)
    ),
    ...(expected.delete ?? []).map(async (id) => (await read(id)) === undefined),
  ]);
  if (!matches.every(Boolean)) throw new StaleRecordWrite();
}

export class UnsupportedStoreVersion extends Error {
  constructor() {
    super(
      "This browser has a different Taskies storage version. Open it with the version that created it. Your data has been left untouched."
    );
  }
}

function createSchema(database: IDBPDatabase<Schema>): void {
  database.createObjectStore("projects", { keyPath: "id" }).createIndex("order", "order");
  const tasks = database.createObjectStore("tasks", { keyPath: "id" });
  tasks.createIndex("projectId", "projectId");
  tasks.createIndex("dueDate", "due.date");
  tasks.createIndex("completedAt", "completedAt");
  tasks.createIndex("parentId", "parentId");
  database.createObjectStore("sections", { keyPath: "id" }).createIndex("projectId", "projectId");
  database.createObjectStore("labels", { keyPath: "id" }).createIndex("name", "name");
  database.createObjectStore("filters", { keyPath: "id" }).createIndex("order", "order");
  const entries = database.createObjectStore("timeEntries", { keyPath: "id" });
  entries.createIndex("taskId", "taskId");
  entries.createIndex("startedAt", "startedAt");
  database.createObjectStore("outbox", { keyPath: "id" }).createIndex("account", "account");
  database.createObjectStore("attachments", { keyPath: "id" }).createIndex("taskId", "taskId");
  for (const name of ["views", "settings", "accounts", "secrets", "meta", "blobs"] as const) {
    database.createObjectStore(name, { keyPath: "id" });
  }
}

export class IndexedDbStore implements Store {
  private constructor(
    private readonly database: IDBPDatabase<Schema>,
    private readonly releaseAttachments?: () => void
  ) {}

  static async open(name = DATABASE): Promise<IndexedDbStore> {
    let incompatible = false;
    try {
      const database = await openDB<Schema>(name, VERSION, {
        upgrade(db, oldVersion, _newVersion, transaction) {
          if (oldVersion === 0) createSchema(db);
          else {
            incompatible = true;
            void transaction.done.catch(() => undefined);
            transaction.abort();
          }
        },
      });
      try {
        return new IndexedDbStore(database, await protectAttachments(database));
      } catch (error) {
        database.close();
        throw error;
      }
    } catch (error) {
      if (incompatible || (error instanceof DOMException && error.name === "VersionError")) {
        throw new UnsupportedStoreVersion();
      }
      throw error;
    }
  }

  private async read(names: Name[]) {
    const transaction = this.database.transaction(names, "readonly");
    const snapshot = emptySnapshot();
    const device = emptyDevice();
    await Promise.all(
      names.map(async (name) => {
        const rows = await transaction.objectStore(name).getAll();
        const table = name in snapshot ? snapshot : device;
        (table[name as keyof typeof table] as unknown[]) = rows;
      })
    );
    await transaction.done;
    return { snapshot, device, revision: withoutStoreRevision(device) };
  }

  async load(): Promise<Snapshot> {
    return (await this.read(KINDS)).snapshot;
  }

  async loadDevice(): Promise<Device> {
    return hideCheckpoints((await this.read(DEVICE_KINDS)).device);
  }

  readSync(): Promise<SyncSnapshot> {
    return this.read(NAMES);
  }

  async readSyncDevice(): Promise<SyncDeviceSnapshot> {
    const { device, revision } = await this.read(DEVICE_KINDS);
    return { device, revision };
  }

  async readQueue(): Promise<QueueSnapshot> {
    const { device, revision } = await this.read(["outbox", "meta"]);
    return { outbox: device.outbox, revision };
  }

  async write(
    change: Change,
    device: DeviceChange = {},
    expected?: Change,
    blobs: BlobRow[] = [],
    revision?: number
  ): Promise<number | null | undefined> {
    const parts = { ...change, ...device } as Partial<Record<Name, Rows<{ id: string }>>>;
    const names = NAMES.filter((name) => parts[name]);
    if (!names.length && !blobs.length && revision === undefined) return;
    const checked = KINDS.filter((kind) => expected?.[kind]);
    const stores = [...new Set([...names, ...checked, "meta", "outbox"] as Name[])];
    const transaction = this.database.transaction(
      blobs.length ? [...stores, "blobs" as const] : stores,
      "readwrite"
    );
    // Every request and `done` reject when the transaction aborts; keep handlers on all of
    // them so an abort never surfaces as an unhandled rejection.
    const pending: Promise<unknown>[] = [];
    const track = (request: Promise<unknown>) => {
      request.catch(() => undefined);
      pending.push(request);
    };
    transaction.done.catch(() => undefined);
    try {
      const meta = transaction.objectStore("meta");
      const marker = await meta.get(STORE_REVISION);
      if (revision !== undefined && revision !== (marker?.seq ?? 0)) {
        await transaction.done;
        return null;
      }
      for (const kind of checked) {
        const rows = expected?.[kind];
        if (rows) await verifyRows(rows, (id) => transaction.objectStore(kind).get(id));
      }
      const next = await nextRevision(marker, () => transaction.objectStore("outbox").getAll());
      if (device.outbox?.put) {
        parts.outbox = {
          ...device.outbox,
          put: device.outbox.put.map((row) =>
            row.version === NEW_OUTBOX_VERSION ? { ...row, version: next } : row
          ),
        };
      }
      for (const blob of blobs) track(transaction.objectStore("blobs").put(blob));
      for (const name of names) {
        const store = transaction.objectStore(name);
        for (const id of parts[name]?.delete ?? []) track(store.delete(id));
        for (const row of parts[name]?.put ?? []) track(store.put(row as never));
      }
      track(meta.put({ id: STORE_REVISION, seq: next }));
      await Promise.all(pending);
      await transaction.done;
      return next;
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // The transaction already aborted on its own.
      }
      throw error;
    }
  }

  async getBlob(id: string): Promise<Blob | undefined> {
    return (await this.database.get("blobs", id))?.bytes;
  }

  async createSecret(row: Secret): Promise<boolean> {
    const transaction = this.database.transaction(["secrets", "meta", "outbox"], "readwrite");
    transaction.done.catch(() => undefined);
    const secrets = transaction.objectStore("secrets");
    const missing = (await secrets.getKey(row.id)) === undefined;
    if (missing) {
      const meta = transaction.objectStore("meta");
      const marker = await meta.get(STORE_REVISION);
      const next = await nextRevision(marker, () => transaction.objectStore("outbox").getAll());
      await secrets.add(row);
      await meta.put({ id: STORE_REVISION, seq: next });
    }
    await transaction.done;
    return missing;
  }

  async putBlob(row: BlobRow, expectedChecksum?: string): Promise<boolean> {
    if (expectedChecksum === undefined) {
      await this.database.put("blobs", row);
      return true;
    }
    const transaction = this.database.transaction(["attachments", "blobs"], "readwrite");
    const attachment = await transaction.objectStore("attachments").get(row.id);
    const current = attachment?.sha256 === expectedChecksum;
    if (current) await transaction.objectStore("blobs").put(row);
    await transaction.done;
    return current;
  }

  async deleteBlobs(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const transaction = this.database.transaction("blobs", "readwrite");
    await Promise.all([...ids.map((id) => transaction.store.delete(id)), transaction.done]);
  }

  async blobIds(): Promise<string[]> {
    return this.database.getAllKeys("blobs");
  }

  close(): void {
    this.database.close();
    this.releaseAttachments?.();
  }
}

async function protectAttachments(
  database: IDBPDatabase<Schema>
): Promise<(() => void) | undefined> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return;
  const name = `taskies:attachments:${database.name}`;
  // Undo lives in each open workspace. Only a workspace opening alone may collect its predecessors' files.
  await locks.request(name, { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    const transaction = database.transaction(["attachments", "blobs"], "readwrite");
    transaction.done.catch(() => undefined);
    const blobs = transaction.objectStore("blobs");
    try {
      const [attached, stored] = await Promise.all([
        transaction.objectStore("attachments").getAllKeys(),
        blobs.getAllKeys(),
      ]);
      const live = new Set(attached);
      await Promise.all([
        ...stored.filter((id) => !live.has(id)).map((id) => blobs.delete(id)),
        transaction.done,
      ]);
    } catch (error) {
      log("warn", "web.store.blobs.clean-failed", { error: String(error) });
    }
  });
  return new Promise((entered, reject) => {
    locks
      .request(name, { mode: "shared" }, () => new Promise<void>((release) => entered(release)))
      .catch(reject);
  });
}
