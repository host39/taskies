// The SQLite store of the Tauri apps (`packages/native`), behind the same `Store` port as IndexedDB.
// Desktop apps seal secret rows. All other data stays in its original JSON, so the
// task rules stay in the domain this app runs as WebAssembly.

import { newId } from "@web/ids";
import { log } from "@web/logging";
import {
  type BlobRow,
  type Change,
  CredentialsLocked,
  DEVICE_KINDS,
  type Device,
  type DeviceChange,
  emptyDevice,
  emptySnapshot,
  hideCheckpoints,
  KINDS,
  type QueueSnapshot,
  type Secret,
  type Snapshot,
  type Store,
  type SyncDeviceSnapshot,
  type SyncSnapshot,
  withoutStoreRevision,
} from "@web/store/types";

/** Tauri's `invoke` (`@tauri-apps/api/core`), passed in so tests can stand in for the app. */
export type Invoke = <T>(
  command: string,
  args?: Record<string, unknown> | ArrayBuffer | Uint8Array,
  options?: { headers: Record<string, string> }
) => Promise<T>;

type Records = Record<string, unknown[]>;
type NativeDevice = Partial<Device> & {
  credentialsLocked?: boolean;
  credentialsMessage?: string;
};

function snapshotFrom(records: Records): Snapshot {
  const snapshot = emptySnapshot();
  for (const kind of KINDS) (snapshot[kind] as unknown[]) = records[kind] ?? [];
  return snapshot;
}

function deviceFrom(records: NativeDevice): Device {
  const device = emptyDevice();
  for (const kind of DEVICE_KINDS) (device[kind] as unknown[]) = records[kind] ?? [];
  return device;
}

function syncDeviceFrom(records: NativeDevice): SyncDeviceSnapshot {
  const device = deviceFrom(records);
  return {
    device,
    revision: withoutStoreRevision(device),
    credentialsLocked: records.credentialsLocked
      ? new CredentialsLocked(device, records.credentialsMessage).message
      : undefined,
  };
}

export class NativeStore implements Store {
  constructor(private readonly invoke: Invoke) {}

  /** Opens the app's store through Tauri's IPC. Only call it inside the Tauri apps. */
  static async open(): Promise<NativeStore> {
    const { invoke } = await import("@tauri-apps/api/core");
    return new NativeStore(invoke as Invoke);
  }

  async load(): Promise<Snapshot> {
    return snapshotFrom(await this.invoke<Records>("store_load"));
  }

  async loadDevice(): Promise<Device> {
    const records = await this.invoke<NativeDevice>("store_load_device");
    const device = deviceFrom(records);
    withoutStoreRevision(device);
    if (records.credentialsLocked) throw new CredentialsLocked(device, records.credentialsMessage);
    return hideCheckpoints(device);
  }

  async readSync(): Promise<SyncSnapshot> {
    const records = await this.invoke<Records & NativeDevice>("store_load_device", {
      scope: "workspace",
    });
    return { snapshot: snapshotFrom(records), ...syncDeviceFrom(records) };
  }

  async readSyncDevice(): Promise<SyncDeviceSnapshot> {
    return syncDeviceFrom(await this.invoke<NativeDevice>("store_load_device", { scope: "sync" }));
  }

  async readQueue(): Promise<QueueSnapshot> {
    const records = await this.invoke<NativeDevice>("store_load_device", { scope: "queue" });
    const device = deviceFrom(records);
    return { outbox: device.outbox, revision: withoutStoreRevision(device) };
  }

  async write(
    change: Change,
    device: DeviceChange = {},
    expected?: Change,
    blobs: BlobRow[] = [],
    expectedRevision?: number
  ): Promise<number | null | undefined> {
    const parts = { ...change, ...device };
    if (!Object.keys(parts).length && !blobs.length && expectedRevision === undefined) return;
    const args = { change: parts, expected, expectedRevision };
    if (!blobs.length) return this.invoke("store_write", args);
    const batch = newId();
    let committed = false;
    try {
      for (const blob of blobs) {
        const bytes = new Uint8Array(await blob.bytes.arrayBuffer());
        await this.invoke("blob_put", bytes, {
          headers: { "x-blob-id": blob.id, "x-blob-batch": batch },
        });
      }
      const result = await this.invoke<number | null>("store_write", {
        ...args,
        blobBatch: { id: batch, attachments: blobs.map(({ id }) => id) },
      });
      committed = result !== null;
      return result;
    } finally {
      if (!committed) {
        try {
          await this.invoke("blob_delete", { ids: [], batch });
        } catch (cleanupError) {
          log("warn", "web.store.blobs.clean-failed", { error: String(cleanupError) });
        }
      }
    }
  }

  async getBlob(id: string): Promise<Blob | undefined> {
    // One flag byte, then the bytes: 1 when the blob is on this device, 0 when it is not.
    const answer = await this.invoke<ArrayBuffer>("blob_get", { id });
    const bytes = new Uint8Array(answer);
    if (bytes[0] !== 1) return undefined;
    return new Blob([bytes.subarray(1)]);
  }

  createSecret(row: Secret): Promise<boolean> {
    return this.invoke("store_create_secret", row);
  }

  async putBlob(row: BlobRow, expectedChecksum?: string): Promise<boolean> {
    const bytes = new Uint8Array(await row.bytes.arrayBuffer());
    return this.invoke("blob_put", bytes, {
      headers: {
        "x-blob-id": row.id,
        ...(expectedChecksum === undefined ? {} : { "x-blob-checksum": expectedChecksum }),
      },
    });
  }

  async deleteBlobs(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.invoke("blob_delete", { ids });
  }

  async blobIds(): Promise<string[]> {
    return this.invoke<string[]>("blob_ids");
  }

  close(): void {
    // The app owns the SQLite connection and closes it on exit.
  }
}
