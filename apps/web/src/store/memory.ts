// In-memory store for tests and for browsers where IndexedDB is unavailable (some private
// windows). Data is lost on reload.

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

  async write(change: Change, device: DeviceChange = {}): Promise<void> {
    for (const kind of KINDS) {
      apply(this.data.get(kind), change[kind] as Rows<{ id: string }> | undefined);
    }
    for (const kind of DEVICE_KINDS) {
      apply(this.data.get(kind), device[kind] as Rows<{ id: string }> | undefined);
    }
  }

  private blobs = new Map<string, ArrayBuffer>();

  async getBlob(id: string): Promise<ArrayBuffer | undefined> {
    return this.blobs.get(id)?.slice(0);
  }

  async putBlob(row: BlobRow): Promise<void> {
    this.blobs.set(row.id, row.bytes.slice(0));
  }

  async deleteBlobs(ids: string[]): Promise<void> {
    for (const id of ids) this.blobs.delete(id);
  }

  async blobIds(): Promise<string[]> {
    return [...this.blobs.keys()];
  }

  close(): void {}
}
