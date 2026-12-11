// App backups in the desktop app (`apps/dap/src/backups.rs`): a folder on disk, `backups` in
// the app's data folder until the person picks another one in the system dialog. The web app
// names files only; the app keeps the folder.

import {
  type BackupFolder,
  describe,
  type FolderShelf,
  type StoredBackup,
} from "@web/backups/shelf";
import type { Invoke } from "@web/store/native";

type Entry = { name: string; size: number };

export class NativeShelf implements FolderShelf {
  constructor(private readonly invoke: Invoke) {}

  /** Only call it inside the desktop app. */
  static async open(): Promise<NativeShelf> {
    const { invoke } = await import("@tauri-apps/api/core");
    return new NativeShelf(invoke as Invoke);
  }

  async list(): Promise<StoredBackup[]> {
    const entries = await this.invoke<Entry[]>("backup_list");
    return entries
      .flatMap((entry) => describe(entry.name, entry.size) ?? [])
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async write(name: string, bytes: Uint8Array): Promise<void> {
    await this.invoke("backup_write", bytes, { headers: { "x-backup-name": name } });
  }

  async read(name: string): Promise<Uint8Array> {
    return new Uint8Array(await this.invoke<ArrayBuffer>("backup_read", { name }));
  }

  async remove(name: string): Promise<void> {
    await this.invoke("backup_remove", { name });
  }

  folder(): Promise<BackupFolder> {
    return this.invoke<BackupFolder>("backup_folder");
  }

  async pick(): Promise<BackupFolder | undefined> {
    return (await this.invoke<BackupFolder | null>("backup_pick")) ?? undefined;
  }

  reset(): Promise<BackupFolder> {
    return this.invoke<BackupFolder>("backup_reset");
  }
}
