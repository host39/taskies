// In-memory store for tests and for browsers where IndexedDB is unavailable (some private
// windows). Data is lost on reload.

import type { Project, Task } from "@taskies/wasm";
import type { Change, Snapshot, Store } from "@web/store/types";

export class MemoryStore implements Store {
  private projects = new Map<string, Project>();
  private tasks = new Map<string, Task>();

  async load(): Promise<Snapshot> {
    return {
      projects: structuredClone([...this.projects.values()]),
      tasks: structuredClone([...this.tasks.values()]),
    };
  }

  async write(change: Change): Promise<void> {
    for (const project of change.putProjects ?? []) {
      this.projects.set(project.id, structuredClone(project));
    }
    for (const id of change.deleteProjects ?? []) {
      this.projects.delete(id);
    }
    for (const task of change.putTasks ?? []) {
      this.tasks.set(task.id, structuredClone(task));
    }
    for (const id of change.deleteTasks ?? []) {
      this.tasks.delete(id);
    }
  }

  close(): void {}
}
