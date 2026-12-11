// App backups in a browser: the origin private file system, or in Chromium browsers a folder the
// person picks with the File System Access API (`showDirectoryPicker`). The browser keeps the
// folder's handle, not its path; the handle lives in IndexedDB, and the browser may ask again
// for access after a restart, which takes a click in the settings.

import {
  type BackupFolder,
  DirectoryShelf,
  type FolderShelf,
  opfsFolder,
} from "@web/backups/shelf";
import { type IDBPDatabase, openDB } from "idb";

type Mode = { mode: "readwrite" };
/** The parts of the File System Access API that the DOM typings leave out. */
type Grantable = FileSystemDirectoryHandle & {
  queryPermission(options: Mode): Promise<PermissionState>;
  requestPermission(options: Mode): Promise<PermissionState>;
};
type Picker = (options: { id: string; mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;

const DATABASE = "taskies-backup-folder";
const STORE = "folder";
const KEY = "picked";

/** What the settings page shows for the browser's own storage. */
const OWN = "This browser's storage";

function picker(): Picker | undefined {
  const pick = (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker;
  return typeof pick === "function" ? pick.bind(globalThis) : undefined;
}

/** True where the browser can write backups to a folder the person picks. */
export function canPickFolder(): boolean {
  return picker() !== undefined;
}

export class BrowserShelf extends DirectoryShelf implements FolderShelf {
  private db: Promise<IDBPDatabase> | undefined;

  private open(): Promise<IDBPDatabase> {
    this.db ??= openDB(DATABASE, 1, {
      upgrade(db) {
        db.createObjectStore(STORE);
      },
    });
    return this.db;
  }

  private async picked(): Promise<Grantable | undefined> {
    return (await (await this.open()).get(STORE, KEY)) as Grantable | undefined;
  }

  /** The picked folder once the browser allows it, else the browser's own storage. */
  protected override async handle(): Promise<FileSystemDirectoryHandle> {
    const folder = await this.picked();
    if (!folder) return opfsFolder();
    const mode: Mode = { mode: "readwrite" };
    if ((await folder.queryPermission(mode)) === "granted") return folder;
    // Works only right after a click; a scheduled run fails and says what to do.
    const answer = await folder.requestPermission(mode).catch(() => "prompt" as const);
    if (answer === "granted") return folder;
    throw new Error(
      `The browser no longer lets Taskies write to the folder "${folder.name}". Choose it again in Automatic backups.`
    );
  }

  async folder(): Promise<BackupFolder> {
    const folder = await this.picked();
    return folder ? { path: folder.name, default: false } : { path: OWN, default: true };
  }

  async pick(): Promise<BackupFolder | undefined> {
    const pick = picker();
    if (!pick) throw new Error("This browser cannot write to a folder you pick.");
    let folder: FileSystemDirectoryHandle;
    try {
      folder = await pick({ id: "taskies-backups", mode: "readwrite" });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return undefined;
      throw error;
    }
    await (await this.open()).put(STORE, folder, KEY);
    return { path: folder.name, default: false };
  }

  async reset(): Promise<BackupFolder> {
    await (await this.open()).delete(STORE, KEY);
    return { path: OWN, default: true };
  }
}
