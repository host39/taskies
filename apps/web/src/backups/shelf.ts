// Where scheduled app backups are kept on the device (`docs/backup.md`, "App Backups"): the
// origin private file system (OPFS) of the web view, which every platform's web view offers,
// or memory where it is missing (tests, very old browsers).

/** One backup file kept on the device. */
export type StoredBackup = {
  name: string;
  /** When it was written, from its name. */
  createdAt: number;
  size: number;
  encrypted: boolean;
};

export interface Shelf {
  /** Newest first. */
  list(): Promise<StoredBackup[]>;
  write(name: string, bytes: Uint8Array): Promise<void>;
  read(name: string): Promise<Uint8Array>;
  remove(name: string): Promise<void>;
}

const PATTERN = /^taskies-backup-(\d+)\.zip(\.age)?$/;

/** `taskies-backup-<ms>.zip`, or `.zip.age` when encrypted. */
export function shelfName(createdAt: number, encrypted: boolean): string {
  return `taskies-backup-${createdAt}.zip${encrypted ? ".age" : ""}`;
}

/** The backup a file name describes, or `undefined` for any other file. */
export function describe(name: string, size: number): StoredBackup | undefined {
  const match = PATTERN.exec(name);
  if (!match) return undefined;
  return { name, createdAt: Number(match[1]), size, encrypted: match[2] !== undefined };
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

/** Backups in the `backups` folder of the origin private file system. */
export class OpfsShelf implements Shelf {
  private async folder(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle("backups", { create: true });
  }

  async list(): Promise<StoredBackup[]> {
    const folder = await this.folder();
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
    const handle = await (await this.folder()).getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(bytes as Uint8Array<ArrayBuffer>);
    await writable.close();
  }

  async read(name: string): Promise<Uint8Array> {
    const handle = await (await this.folder()).getFileHandle(name);
    return new Uint8Array(await (await handle.getFile()).arrayBuffer());
  }

  async remove(name: string): Promise<void> {
    await (await this.folder()).removeEntry(name);
  }
}

/** OPFS where the browser has it, else memory (backups then last until the page closes). */
export function deviceShelf(): Shelf {
  const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
  return typeof storage?.getDirectory === "function" ? new OpfsShelf() : new MemoryShelf();
}
