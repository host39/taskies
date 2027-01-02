import { planDelete } from "@taskies/wasm";
import type { Change, Snapshot } from "@web/store/types";
import { recordAccountIds } from "@web/sync/outbox";

export type DeletionTarget = { kind: "task" | "section" | "project"; id: string };

export type DeletionPlan = {
  target: DeletionTarget;
  name: string;
  account: string | null;
  change: Pick<Change, "projects" | "sections" | "tasks" | "attachments" | "timeEntries">;
};

const TARGET_ROWS = {
  task: "tasks",
  section: "sections",
  project: "projects",
} as const;

export function planDeletion(snapshot: Snapshot, target: DeletionTarget): DeletionPlan {
  const { kind, id } = target;
  const { projects, sections, tasks, timeEntries, attachments } = snapshot;
  const { name, deleted } = planDelete(
    {
      ...(kind === "project" && { projects }),
      ...(kind !== "task" && { sections }),
      tasks,
      timeEntries,
      attachments,
    },
    kind,
    id
  );
  const targetRows = TARGET_ROWS[kind];
  const row = snapshot[targetRows].find((item) => item.id === id);
  const change = {
    ...(kind === "project" && { projects: { delete: deleted.projects.sort() } }),
    ...(kind !== "task" && { sections: { delete: deleted.sections.sort() } }),
    tasks: { delete: deleted.tasks.sort() },
    timeEntries: { delete: deleted.timeEntries.sort() },
    attachments: { delete: deleted.attachments.sort() },
  };
  return {
    target,
    name,
    account: recordAccountIds([[targetRows, row]], snapshot)[0] ?? null,
    change,
  };
}
