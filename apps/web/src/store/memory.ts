// In-memory store for tests and for browsers where IndexedDB is unavailable (some private
// windows). Data is lost on reload.
import type { Task } from "@taskies/wasm";
import {
  type BlobRow,
  type Change,
  DEVICE_KINDS,
  type Device,
  type DeviceChange,
  emptyDevice,
  emptySnapshot,
  KINDS,
  type Rows,
  type Secret,
  type Snapshot,
  type Store,
} from "@web/store/types";

type Table = Map<string, { id: string }>;

function apply(table: Table | undefined, rows: Rows<{ id: string }> | undefined): void {
  for (const id of rows?.delete ?? []) table?.delete(id);
  for (const row of rows?.put ?? []) table?.set(row.id, structuredClone(row));
}

function read(table: Table | undefined): { id: string }[] {
  return structuredClone([...(table?.values() ?? [])]);
}

export class MemoryStore implements Store {
  private data = new Map<string, Table>(
    [...KINDS, ...DEVICE_KINDS].map((kind) => [kind, new Map()])
  );

  async load(): Promise<Snapshot> {
    const snapshot = emptySnapshot();
    for (const kind of KINDS) {
      (snapshot[kind] as { id: string }[]) = read(this.data.get(kind));
    }
    return snapshot;
  }

  async loadDevice(): Promise<Device> {
    const device = emptyDevice();
    for (const kind of DEVICE_KINDS) {
      (device[kind] as { id: string }[]) = read(this.data.get(kind));
    }
    return device;
  }

  async write(
    change: Change,
    device: DeviceChange = {},
    _expectedTasks?: Rows<Task>,
    blobs: BlobRow[] = []
  ): Promise<void> {
    const staged = new Map<string, Table>();
    const parts = { ...change, ...device };
    for (const [kind, rows] of Object.entries(parts)) {
      const table = new Map(this.data.get(kind));
      apply(table, rows);
      staged.set(kind, table);
    }
    for (const [kind, table] of staged) this.data.set(kind, table);
    for (const blob of blobs) this.blobs.set(blob.id, blob.bytes);
  }

  async createSecret(row: Secret): Promise<boolean> {
    const secrets = this.data.get("secrets");
    if (!secrets || secrets.has(row.id)) return false;
    secrets.set(row.id, { ...row });
    return true;
  }

  private blobs = new Map<string, Blob>();

  async getBlob(id: string): Promise<Blob | undefined> {
    return this.blobs.get(id);
  }

  async putBlob(row: BlobRow, expectedChecksum?: string): Promise<boolean> {
    const attachment = this.data.get("attachments")?.get(row.id);
    if (
      expectedChecksum !== undefined &&
      (!attachment || !("sha256" in attachment) || attachment.sha256 !== expectedChecksum)
    ) {
      return false;
    }
    this.blobs.set(row.id, row.bytes);
    return true;
  }

  async deleteBlobs(ids: string[]): Promise<void> {
    for (const id of ids) this.blobs.delete(id);
  }

  async blobIds(): Promise<string[]> {
    return [...this.blobs.keys()];
  }

  close(): void {}
}
