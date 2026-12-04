// In-memory store for tests and for browsers where IndexedDB is unavailable (some private
// windows). Data is lost on reload.

import { type Change, emptySnapshot, KINDS, type Snapshot, type Store } from "@web/store/types";

export class MemoryStore implements Store {
  private data = new Map(KINDS.map((kind) => [kind, new Map<string, { id: string }>()]));

  async load(): Promise<Snapshot> {
    const snapshot = emptySnapshot();
    for (const kind of KINDS) {
      (snapshot[kind] as { id: string }[]) = structuredClone([
        ...(this.data.get(kind)?.values() ?? []),
      ]);
    }
    return snapshot;
  }

  async write(change: Change): Promise<void> {
    for (const kind of KINDS) {
      const rows = this.data.get(kind);
      for (const id of change[kind]?.delete ?? []) {
        rows?.delete(id);
      }
      for (const row of (change[kind]?.put ?? []) as { id: string }[]) {
        rows?.set(row.id, structuredClone(row));
      }
    }
  }

  close(): void {}
}
