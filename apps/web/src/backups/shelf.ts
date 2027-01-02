// Where scheduled app backups are kept on the device (`docs/backup.md`, "App Backups"): the
// origin private file system (OPFS) of the web view, which every platform's web view offers,
// or memory where it is missing (tests, very old browsers). The desktop app (`native.ts`) and
// Chromium browsers (`browser.ts`) can write them to a folder the person picks instead.

/** One backup file kept on the device. */
export type StoredBackup = {
  name: string;
  /** When it was written, from its name. */
  createdAt: number;
  size: number;
  encrypted: boolean;
  deviceId?: string;
};

export interface Shelf {
  /** Newest first. */
  list(): Promise<StoredBackup[]>;
  write(name: string, bytes: Uint8Array): Promise<void>;
  read(name: string): Promise<Uint8Array>;
  remove(name: string): Promise<void>;
}

/** Where backups go, on shelves whose folder the person can pick. */
export type BackupFolder = {
  /** The folder's path, or its name where the browser shows no path. */
  path: string;
  /** True for the app's own storage, before the person picks a folder. */
  default: boolean;
};

/** A shelf the person can point at a folder of their own. */
export interface FolderShelf extends Shelf {
  folder(): Promise<BackupFolder>;
  /** Asks for a folder; `undefined` when the person cancels. */
  pick(): Promise<BackupFolder | undefined>;
  /** Back to the app's own storage; backups in the picked folder stay there. */
  reset(): Promise<BackupFolder>;
}

export function canPick(shelf: Shelf): shelf is FolderShelf {
  return "pick" in shelf;
}

const DEVICE_ID = /^[0-9a-f]{32}$/;
const PATTERN = /^taskies-backup-(\d+)(?:-([0-9a-f]{32})(?:-[0-9a-f]{32})?)?\.zip(\.age)?$/;

export function isDeviceId(value: string | null | undefined): value is string {
  return typeof value === "string" && DEVICE_ID.test(value);
}

export function shelfName(
  createdAt: number,
  encrypted: boolean,
  deviceId?: string,
  nonce?: string
): string {
  const identity = deviceId ? `-${deviceId}${nonce ? `-${nonce}` : ""}` : "";
  return `taskies-backup-${createdAt}${identity}.zip${encrypted ? ".age" : ""}`;
}

export function describe(name: string, size: number): StoredBackup | undefined {
  const match = PATTERN.exec(name);
  if (!match) return undefined;
  return {
    name,
    createdAt: Number(match[1]),
    size,
    encrypted: match[3] !== undefined,
    deviceId: match[2],
  };
}

function newest(backups: StoredBackup[]): StoredBackup[] {
  return backups.sort((a, b) => b.createdAt - a.createdAt);
}

/** Backups in memory, for tests and where the browser has no OPFS. */
export class MemoryShelf implements Shelf {
  readonly files = new Map<string, Uint8Array>();

  async list(): Promise<StoredBackup[]> {
    return newest([...this.files].flatMap(([name, bytes]) => describe(name, bytes.length) ?? []));
  }

  async write(name: string, bytes: Uint8Array): Promise<void> {
    this.files.set(name, bytes);
  }

  async read(name: string): Promise<Uint8Array> {
    const bytes = this.files.get(name);
    if (!bytes) throw new Error("That backup is gone.");
    return bytes;
  }

  async remove(name: string): Promise<void> {
    this.files.delete(name);
  }
}

/** The `backups` folder of the origin private file system. */
export async function opfsFolder(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("backups", { create: true });
}

/** Backups in a folder of the File System API: OPFS, or a folder picked in Chromium. */
export class DirectoryShelf implements Shelf {
  /** The folder the files go to; OPFS unless a subclass says otherwise. */
  protected handle(): Promise<FileSystemDirectoryHandle> {
    return opfsFolder();
  }

  async list(): Promise<StoredBackup[]> {
    const folder = await this.handle();
    const found: StoredBackup[] = [];
    // `entries()` is missing from the DOM typings of some TypeScript versions.
    const entries = (
      folder as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }
    ).entries();
    for await (const [name, handle] of entries) {
      if (handle.kind !== "file") continue;
      const file = await (handle as FileSystemFileHandle).getFile();
      const backup = describe(name, file.size);
      if (backup) found.push(backup);
    }
    return newest(found);
  }

  async write(name: string, bytes: Uint8Array): Promise<void> {
    const folder = await this.handle();
    try {
      await folder.getFileHandle(name);
      throw new Error("A backup already exists with that name.");
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
    }
    const handle = await folder.getFileHandle(name, { create: true });
    let writable: FileSystemWritableFileStream | undefined;
    try {
      writable = await handle.createWritable();
      await writable.write(bytes as Uint8Array<ArrayBuffer>);
      await writable.close();
    } catch (error) {
      await writable?.abort().catch(() => undefined);
      await folder.removeEntry(name).catch(() => undefined);
      throw error;
    }
  }

  async read(name: string): Promise<Uint8Array> {
    const handle = await (await this.handle()).getFileHandle(name);
    return new Uint8Array(await (await handle.getFile()).arrayBuffer());
  }

  async remove(name: string): Promise<void> {
    await (await this.handle()).removeEntry(name);
  }
}

/** OPFS where the browser has it, else memory (backups then last until the page closes). */
export function deviceShelf(): Shelf {
  const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
  return typeof storage?.getDirectory === "function" ? new DirectoryShelf() : new MemoryShelf();
}
