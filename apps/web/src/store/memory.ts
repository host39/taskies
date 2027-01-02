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
  hideCheckpoints,
  KINDS,
  NEW_OUTBOX_VERSION,
  type QueueSnapshot,
  type Rows,
  type Secret,
  type Snapshot,
  StaleRecordWrite,
  type Store,
  type SyncDeviceSnapshot,
  type SyncSnapshot,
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
  private revision = 0;
  private data = new Map<string, Table>(
    [...KINDS, ...DEVICE_KINDS].map((kind) => [kind, new Map()])
  );

  async load(): Promise<Snapshot> {
    return this.snapshot();
  }

  private snapshot(): Snapshot {
    const snapshot = emptySnapshot();
    for (const kind of KINDS) {
      (snapshot[kind] as { id: string }[]) = read(this.data.get(kind));
    }
    return snapshot;
  }

  async loadDevice(): Promise<Device> {
    return hideCheckpoints(this.device());
  }

  private device(): Device {
    const device = emptyDevice();
    for (const kind of DEVICE_KINDS) {
      (device[kind] as { id: string }[]) = read(this.data.get(kind));
    }
    return device;
  }

  async readSync(): Promise<SyncSnapshot> {
    return { snapshot: this.snapshot(), device: this.device(), revision: this.revision };
  }

  async readSyncDevice(): Promise<SyncDeviceSnapshot> {
    return { device: this.device(), revision: this.revision };
  }

  async readQueue(): Promise<QueueSnapshot> {
    return { outbox: this.device().outbox, revision: this.revision };
  }

  async write(
    change: Change,
    device: DeviceChange = {},
    expected?: Change,
    blobs: BlobRow[] = [],
    expectedRevision?: number
  ): Promise<number | null | undefined> {
    if (expectedRevision !== undefined && expectedRevision !== this.revision) return null;
    for (const [kind, rows] of Object.entries(expected ?? {})) {
      const current = this.data.get(kind);
      if (
        rows.put?.some((row) => JSON.stringify(current?.get(row.id)) !== JSON.stringify(row)) ||
        rows.delete?.some((id) => current?.has(id))
      ) {
        throw new StaleRecordWrite();
      }
    }
    const next = Math.max(Date.now(), this.revision + 1);
    if (device.outbox?.put) {
      device = {
        ...device,
        outbox: {
          ...device.outbox,
          put: device.outbox.put.map((row) =>
            row.version === NEW_OUTBOX_VERSION ? { ...row, version: next } : row
          ),
        },
      };
    }
    const staged = new Map<string, Table>();
    for (const [kind, rows] of Object.entries({ ...change, ...device })) {
      const table = new Map(this.data.get(kind));
      apply(table, rows);
      staged.set(kind, table);
    }
    for (const [kind, table] of staged) this.data.set(kind, table);
    for (const blob of blobs) this.blobs.set(blob.id, blob.bytes);
    this.revision = next;
    return next;
  }

  async createSecret(row: Secret): Promise<boolean> {
    const secrets = this.data.get("secrets");
    if (!secrets || secrets.has(row.id)) return false;
    secrets.set(row.id, { ...row });
    this.revision = Math.max(Date.now(), this.revision + 1);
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
