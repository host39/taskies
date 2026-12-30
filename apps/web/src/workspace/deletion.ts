import { subprojects, subtree } from "@taskies/wasm";
import type { Change, Snapshot } from "@web/store/types";
import { accountsFor } from "@web/sync/outbox";

export type DeletionTarget = { kind: "task" | "section" | "project"; id: string };

export type DeletionPlan = {
  target: DeletionTarget;
  name: string;
  account: string | null;
  change: Pick<Change, "projects" | "sections" | "tasks" | "attachments" | "timeEntries">;
};

function taskDeletion(snapshot: Snapshot, ids: string[]): DeletionPlan["change"] {
  const tasks = new Set(ids);
  return {
    tasks: { delete: [...ids].sort() },
    timeEntries: {
      delete: snapshot.timeEntries
        .filter((entry) => tasks.has(entry.taskId))
        .map((row) => row.id)
        .sort(),
    },
    attachments: {
      delete: snapshot.attachments
        .filter((file) => tasks.has(file.taskId))
        .map((row) => row.id)
        .sort(),
    },
  };
}

export function planDeletion(snapshot: Snapshot, target: DeletionTarget): DeletionPlan {
  const { kind, id } = target;
  if (kind === "task") {
    const task = snapshot.tasks.find((row) => row.id === id);
    if (!task) throw new Error("This task no longer exists");
    return {
      target,
      name: task.title,
      account: accountsFor([["tasks", task]], snapshot)[0] ?? null,
      change: taskDeletion(snapshot, subtree(snapshot.tasks, id)),
    };
  }
  if (kind === "section") {
    const section = snapshot.sections.find((row) => row.id === id);
    if (!section) throw new Error("This section no longer exists");
    const tasks = snapshot.tasks.filter((task) => task.sectionId === id).map((task) => task.id);
    return {
      target,
      name: section.name,
      account: accountsFor([["sections", section]], snapshot)[0] ?? null,
      change: { sections: { delete: [id] }, ...taskDeletion(snapshot, tasks) },
    };
  }
  const project = snapshot.projects.find((row) => row.id === id);
  if (!project) throw new Error("This project no longer exists");
  if (project.inbox) throw new Error("The Inbox cannot be deleted");
  const projects = new Set([id, ...subprojects(snapshot.projects, id)]);
  const tasks = snapshot.tasks
    .filter((task) => projects.has(task.projectId))
    .map((task) => task.id);
  const sections = snapshot.sections.filter((section) => projects.has(section.projectId));
  return {
    target,
    name: project.name,
    account: accountsFor([["projects", project]], snapshot)[0] ?? null,
    change: {
      projects: { delete: [...projects].sort() },
      sections: { delete: sections.map((section) => section.id).sort() },
      ...taskDeletion(snapshot, tasks),
    },
  };
}
