import { describe, expect, test } from "@rstest/core";
import { DesktopShelf, NativeShelf } from "@web/backups/native";
import { canPick } from "@web/backups/shelf";
import type { Invoke } from "@web/store/native";

type Call = { command: string; args: unknown; headers?: Record<string, string> };

function fake(answers: Record<string, unknown>): { shelf: DesktopShelf; calls: Call[] } {
  const calls: Call[] = [];
  const invoke = (async (command, args, options) => {
    calls.push({ command, args, headers: options?.headers });
    return answers[command];
  }) as Invoke;
  return { shelf: new DesktopShelf(invoke), calls };
}

describe("NativeShelf", () => {
  test("lists backup files newest first and skips other names", async () => {
    const { shelf } = fake({
      backup_list: [
        { name: "taskies-backup-1.zip", size: 3 },
        { name: "taskies-backup-9.zip.age", size: 5 },
        { name: "notes.txt", size: 1 },
      ],
    });
    expect(await shelf.list()).toEqual([
      { name: "taskies-backup-9.zip.age", createdAt: 9, size: 5, encrypted: true },
      { name: "taskies-backup-1.zip", createdAt: 1, size: 3, encrypted: false },
    ]);
  });

  test("sends the bytes raw and names the file in a header", async () => {
    const { shelf, calls } = fake({});
    const bytes = new Uint8Array([1, 2, 3]);
    await shelf.write("taskies-backup-2.zip", bytes);
    expect(calls).toEqual([
      {
        command: "backup_write",
        args: bytes,
        headers: { "x-backup-name": "taskies-backup-2.zip" },
      },
    ]);
  });

  test("picks a folder, or nothing when the dialog is cancelled", async () => {
    const { shelf } = fake({ backup_pick: null });
    expect(canPick(shelf)).toBe(true);
    expect(canPick(new NativeShelf((async () => undefined) as Invoke))).toBe(false);
    expect(await shelf.pick()).toBeUndefined();
    const picked = fake({ backup_pick: { path: "/home/me/Backups", default: false } });
    expect(await picked.shelf.pick()).toEqual({ path: "/home/me/Backups", default: false });
  });
});
