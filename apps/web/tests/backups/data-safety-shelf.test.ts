import { expect, test } from "@rstest/core";
import { DirectoryShelf, shelfName } from "@web/backups/shelf";

class FolderShelf extends DirectoryShelf {
  constructor(private readonly folder: FileSystemDirectoryHandle) {
    super();
  }

  protected override async handle(): Promise<FileSystemDirectoryHandle> {
    return this.folder;
  }
}

test.each(["open", "write", "close"] as const)(
  "a failed file %s leaves no partial backup and preserves existing files",
  async (step) => {
    const existing = shelfName(1, false);
    const attempted = shelfName(2, false);
    const files = new Set([existing]);
    const folder = {
      async getFileHandle(name: string, options?: { create: boolean }) {
        if (options?.create) files.add(name);
        if (!files.has(name)) throw new DOMException("Missing backup", "NotFoundError");
        return {
          async createWritable() {
            if (step === "open") throw new Error("Cannot open file");
            return {
              async write() {
                if (step === "write") throw new Error("Cannot write file");
              },
              async close() {
                if (step === "close") throw new Error("Cannot close file");
              },
              async abort() {},
            };
          },
        };
      },
      async removeEntry(name: string) {
        files.delete(name);
      },
    } as unknown as FileSystemDirectoryHandle;
    const shelf = new FolderShelf(folder);
    await expect(shelf.write(attempted, new Uint8Array([0, 1]))).rejects.toThrow("Cannot");
    expect([...files]).toEqual([existing]);
  }
);
