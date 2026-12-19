// Picking and dropping files for attachments (#5): reading them, telling a file drag from other
// drags, and which storage the task's account offers.

import type { Account, Project } from "@taskies/wasm";
import { projectAccounts } from "@web/sync/outbox";
import { type DragEvent, useState } from "react";

/** A picked or dropped file, read into memory. */
export type Picked = { name: string; type: string; bytes: ArrayBuffer };

export function readFiles(files: Iterable<File>): Promise<Picked[]> {
  return Promise.all(
    [...files].map(async (file) => ({
      name: file.name,
      type: file.type,
      bytes: await file.arrayBuffer(),
    }))
  );
}

/** True when a drag carries files (not text or a task being moved). */
export function carriesFiles(event: DragEvent): boolean {
  return [...(event.dataTransfer?.types ?? [])].includes("Files");
}

/** Where a task's attachments are kept. */
export type Storage = "local" | "server" | "device";

/**
 * `server` for a project in a Taskies account (files upload with the records), `device`
 * for a CalDAV or EteSync account (neither syncs attachments here, so they stay on this device), `local` for a local project.
 */
export function storage(projectId: string, projects: Project[], accounts: Account[]): Storage {
  const account = projectAccounts(projects).get(projectId);
  const kind = accounts.find((row) => row.id === account)?.kind;
  if (kind === "taskies" || kind === "webdav") return "server";
  if (kind === "caldav" || kind === "etesync" || kind === "davx") return "device";
  return "local";
}

/**
 * Props that make an element take dropped files, and whether files hover over it now. Other
 * drags (tasks, text) pass through untouched.
 */
export function useFileDrop(onFiles: (files: File[]) => void) {
  const [active, setActive] = useState(false);
  return {
    active,
    props: {
      "data-active": active,
      onDragOver: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setActive(true);
      },
      onDragLeave: (event: DragEvent) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setActive(false);
      },
      onDrop: (event: DragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setActive(false);
        const files = [...event.dataTransfer.files];
        if (files.length) onFiles(files);
      },
    },
  };
}
