import { readFile } from "node:fs/promises";
import { beforeAll, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { type Change, KINDS, type Snapshot } from "@web/store/types";
import { Workspace } from "@web/workspace/workspace";

type DeletionFixture = {
  rows: Partial<Snapshot>;
  cases: {
    kind: "task" | "section" | "project" | "label" | "filter";
    id: string;
    deleted: string[];
    labelChanges?: Record<string, string[]>;
  }[];
};

beforeAll(loadTestDomain);

test("workspace deletions match the domain fixture", async () => {
  const fixture = JSON.parse(
    await readFile(
      new URL("../../../../packages/domain/tests/fixtures/deletion.json", import.meta.url),
      "utf8"
    )
  ) as DeletionFixture;
  for (const { kind, id, deleted, labelChanges } of fixture.cases) {
    const store = new MemoryStore();
    const seeded = Object.fromEntries(
      Object.entries(fixture.rows).map(([kind, rows]) => [kind, { put: rows }])
    ) as Change;
    await store.write(seeded);
    const workspace = await Workspace.open(store);
    const before = workspace.snapshot();
    switch (kind) {
      case "task":
        await workspace.deleteTask(id);
        break;
      case "section":
        await workspace.deleteSection(id);
        break;
      case "project":
        await workspace.deleteProject(id);
        break;
      case "label":
        await workspace.deleteLabel(id);
        break;
      case "filter":
        await workspace.deleteFilter(id);
        break;
    }
    const after = await store.load();
    const removed = KINDS.flatMap((kind) =>
      before[kind]
        .filter((row) => !after[kind].some(({ id }) => id === row.id))
        .map(({ id }) => `${kind}:${id}`)
    );
    expect(removed.sort()).toEqual(deleted);
    const labels = Object.fromEntries(
      after.tasks.flatMap((task) => {
        const previous = before.tasks.find(({ id }) => id === task.id);
        return JSON.stringify(previous?.labels) === JSON.stringify(task.labels)
          ? []
          : [[task.id, task.labels]];
      })
    );
    expect(labels).toEqual(labelChanges ?? {});
  }
});
