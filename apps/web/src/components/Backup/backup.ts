// What the backup screens share: loading the backup module, downloading a file, attachment
// files, and labels.

import type { BackupFile } from "@taskies/wasm/backup";
import type { Workspace } from "@web/workspace/workspace";

type BackupModule = typeof import("@taskies/wasm/backup");

let loading: Promise<BackupModule> | undefined;

/**
 * Loads the backup format (its own WebAssembly module, about twice the size of the domain) on
 * first use, so the app itself starts without it.
 */
export function loadBackupModule(): Promise<BackupModule> {
  loading ??= import("@taskies/wasm/backup").then(async (backup) => {
    await backup.loadBackup();
    return backup;
  });
  loading.catch(() => {
    loading = undefined;
  });
  return loading;
}

/** Saves `bytes` as a file through the browser's download, without any network. */
export function download(bytes: Uint8Array, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * The files of every attachment whose bytes are on this device, for an export, and how many
 * are not (attachments of a Taskies account that this device never opened).
 */
export async function attachmentFiles(
  workspace: Workspace
): Promise<{ files: BackupFile[]; missing: number }> {
  const files: BackupFile[] = [];
  let missing = 0;
  for (const attachment of workspace.snapshot().attachments) {
    const file = await workspace.blob(attachment.id);
    if (!file) {
      missing++;
      continue;
    }
    const { id, name, mimeType } = attachment;
    files.push({ id, name, mimeType, bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  return { files, missing };
}

/** "12 KB", "3.4 MB". */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const NAMES: Record<string, string> = {
  projects: "Projects",
  sections: "Sections",
  labels: "Labels",
  tasks: "Tasks",
  filters: "Filters",
  views: "View settings",
  timeEntries: "Time entries",
  attachments: "Attachments",
  settings: "Settings",
};

/** A collection's name for people ("View settings" for `views`). */
export function collectionName(name: string): string {
  return NAMES[name] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

/** Collections in a fixed order: the known ones first, then the rest by name. */
export function collectionOrder(names: string[]): string[] {
  const known = Object.keys(NAMES);
  const rank = (name: string) => {
    const index = known.indexOf(name);
    return index === -1 ? known.length : index;
  };
  return [...names].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Lets React paint a busy state before a long synchronous WebAssembly call. */
export function nextFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 16));
}
