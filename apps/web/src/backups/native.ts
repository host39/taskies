// App backups in the Tauri apps (`packages/native/src/backups`): a folder on disk, `backups` in
// the app's data folder until the person picks another one in the desktop app's system dialog
// (`apps/dap/src/backups.rs`). The web app names files only; the app keeps the folder. On
// Android, the schedule is also saved for the background run while the app is closed.

import type { AppBackupState, ScheduleLink } from "@web/backups/app";
import {
  type BackupFolder,
  describe,
  type FolderShelf,
  type Shelf,
  type StoredBackup,
} from "@web/backups/shelf";
import type { Invoke } from "@web/store/native";

type Entry = { name: string; size: number };

/** Backup files in the app's data folder (phones). */
export class NativeShelf implements Shelf {
  constructor(protected readonly invoke: Invoke) {}

  /** Only call it inside the Tauri apps. */
  static async invoker(): Promise<Invoke> {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke as Invoke;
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
}

/** Backup files in a folder the person picks (desktop). */
export class DesktopShelf extends NativeShelf implements FolderShelf {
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

/** The schedule file the Android background run reads and updates. */
export function scheduleLink(invoke: Invoke): ScheduleLink {
  return {
    load: async () => (await invoke<AppBackupState | null>("backup_schedule_get")) ?? undefined,
    save: (state) => invoke<void>("backup_schedule_save", { state }),
  };
}
