import { log } from "@web/logging";
import { forgetStoredSnoozes, local, type Memory, storedSnoozes } from "@web/reminders/reminders";
import { DESKTOP_SNOOZES, type Store, type StoredSnooze } from "@web/store/types";

/** Desktop snoozes are acknowledged only after the native SQLite transaction commits. */
export class DesktopSnoozes {
  private values: StoredSnooze[] = [];
  private loading?: Promise<void>;
  private writing = Promise.resolve();
  private legacy: StoredSnooze[] = [];

  private constructor(
    private readonly store: Pick<Store, "loadDevice" | "write">,
    private readonly memory: Memory | undefined
  ) {}

  static async open(
    store: Pick<Store, "loadDevice" | "write">,
    memory = local()
  ): Promise<DesktopSnoozes> {
    const storage = new DesktopSnoozes(store, memory);
    await storage
      .update((values) => values)
      .catch((error: unknown) =>
        log("warn", "web.reminders.storage.failed", { error: String(error) })
      );
    return storage;
  }

  load(): Promise<void> {
    this.loading ??= this.store
      .loadDevice()
      .then(({ meta }) => {
        const row = meta.find((row) => row.id === DESKTOP_SNOOZES);
        this.values = (row ? (row.desktopSnoozes ?? []) : storedSnoozes(this.memory)).filter(
          (snooze) => typeof snooze?.taskId === "string" && typeof snooze.until === "string"
        );
        this.legacy = row ? [] : this.values;
      })
      .catch((error: unknown) => {
        this.loading = undefined;
        throw error;
      });
    return this.loading;
  }

  read(): StoredSnooze[] {
    return this.values;
  }

  update(change: (values: StoredSnooze[]) => StoredSnooze[]): Promise<void> {
    const next = this.writing.then(async () => {
      await this.load();
      const values = change(this.values);
      if (values === this.values && !this.legacy.length) return;
      await this.store.write(
        {},
        { meta: { put: [{ id: DESKTOP_SNOOZES, seq: 1, desktopSnoozes: values }] } }
      );
      this.values = values;
      forgetStoredSnoozes(this.memory, this.legacy);
      this.legacy = [];
    });
    this.writing = next.catch(() => undefined);
    return next;
  }
}
