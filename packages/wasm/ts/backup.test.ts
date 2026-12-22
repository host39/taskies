import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, test } from "@rstest/core";
import {
  type BackupData,
  backupFileName,
  exportBackup,
  isEncryptedBackup,
  loadBackup,
  openBackup,
  planImport,
} from "#ts/backup";
import { createInbox, createProject, createTask, loadDomain } from "#ts/index";

beforeAll(async () => {
  const pkg = new URL("../pkg/", import.meta.url);
  await loadDomain({ module_or_path: await readFile(new URL("taskies_wasm_bg.wasm", pkg)) });
  await loadBackup({
    module_or_path: await readFile(new URL("taskies_backup_wasm_bg.wasm", pkg)),
  });
});

const NOW = Date.UTC(2026, 11, 4, 9, 30);

function sample(): BackupData {
  const inbox = createInbox("inbox", NOW);
  const home = createProject({ name: "Home", order: 1 }, "home", NOW);
  const task = createTask(
    {
      projectId: "home",
      title: "Pay rent",
      notes: "On the 1st",
      due: { date: "2026-12-01", time: null },
      order: 1,
    },
    "rent",
    NOW
  );
  return {
    projects: [inbox, home],
    sections: [],
    labels: [],
    tasks: [task],
    filters: [],
    views: [
      {
        id: "project:home",
        order: 0,
        options: {
          sort: [],
          group: "none",
          showCompleted: true,
          flat: false,
          compact: false,
          layout: "list",
          board: { columns: "section", collapsed: [] },
        },
      },
    ],
    settings: [{ id: "theme", value: "dark", updatedAt: NOW }],
    timeEntries: [
      {
        id: "spent",
        taskId: "rent",
        startedAt: NOW - 600_000,
        endedAt: NOW,
        pausedAt: null,
        pausedMs: 60_000,
        note: "Bank",
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    attachments: [],
  };
}

const empty: BackupData = {
  projects: [],
  sections: [],
  labels: [],
  tasks: [],
  filters: [],
  views: [],
  timeEntries: [],
  attachments: [],
};

describe("backup in WebAssembly", () => {
  test("exports and opens a backup with the same data", () => {
    const data = sample();
    const bytes = exportBackup(data, { app: "0.0.0", now: NOW });
    expect(isEncryptedBackup(bytes)).toBe(false);
    expect([...bytes.slice(0, 2)]).toEqual([0x50, 0x4b]);
    const { manifest, data: back } = openBackup(bytes);
    expect(back).toEqual(data);
    expect(manifest).toMatchObject({
      format: "taskies-backup",
      version: 1,
      createdAt: "2026-12-04T09:30:00Z",
      counts: { projects: 2, tasks: 1, settings: 1 },
    });
  });

  test("carries attachment records and files", () => {
    const data = sample();
    const bytes = new TextEncoder().encode("hello");
    data.attachments = [
      {
        id: "a1",
        taskId: "rent",
        name: "Receipt.txt",
        mimeType: "text/plain",
        size: 5,
        sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
        createdAt: NOW,
        updatedAt: NOW,
      },
    ];
    const file = { id: "a1", name: "Receipt.txt", mimeType: "text/plain", bytes };
    const opened = openBackup(exportBackup(data, { app: "0.0.0", now: NOW }, [file]));
    expect(opened.data).toEqual(data);
    expect(opened.manifest.attachments.map((entry) => entry.path)).toEqual(["attachments/a1.txt"]);
    expect(opened.attachments).toHaveLength(1);
    expect(opened.attachments[0]?.name).toBe("Receipt.txt");
    expect(new TextDecoder().decode(opened.attachments[0]?.bytes)).toBe("hello");
  });

  test("encrypts with a password and refuses a wrong one", () => {
    const data = sample();
    const bytes = exportBackup(data, {
      app: "0.0.0",
      now: NOW,
      password: "secret",
      workFactor: 10,
    });
    expect(isEncryptedBackup(bytes)).toBe(true);
    expect(() => openBackup(bytes)).toThrow("encrypted");
    expect(() => openBackup(bytes, "wrong")).toThrow("The password is wrong");
    expect(openBackup(bytes, "secret").data).toEqual(data);
  });

  test("rejects a file that is not a backup", () => {
    expect(() => openBackup(new TextEncoder().encode("hello"))).toThrow("not a Taskies backup");
  });

  test("plans a merge and a replace", () => {
    const data = sample();
    const merge = planImport(data, empty, { mode: "merge", now: NOW, inbox: "inbox" });
    expect(merge.change.tasks.put).toHaveLength(1);
    expect(merge.report.collections.tasks).toEqual({
      added: 1,
      updated: 0,
      skipped: 0,
      removed: 0,
    });

    const replace = planImport(empty, data, { mode: "replace", now: NOW, inbox: "inbox" });
    expect(replace.change.tasks.delete).toEqual(["rent"]);
    expect(replace.change.projects.delete).toEqual(["home"]);
    expect(
      (replace.change as unknown as BackupData & { settings: { delete: string[] } }).settings.delete
    ).toEqual(["theme"]);
  });

  test("names files by date and encryption", () => {
    expect(backupFileName("2026-11-26", false)).toBe("taskies-backup-2026-11-26.zip");
    expect(backupFileName("2026-11-26", true)).toBe("taskies-backup-2026-11-26.zip.age");
  });
});
