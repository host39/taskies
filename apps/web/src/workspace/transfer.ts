import type { Project, TaskDefaults } from "@taskies/wasm";
import type { Change, ProjectMove, Snapshot } from "@web/store/types";

function mapped(index: Map<string, string>, id: string): string {
  const match = index.get(id);
  if (!match)
    throw new Error("A linked row falls outside this project. Check its references first.");
  return match;
}

/** Independent IDs let another device pull the copy before or after the original is removed. */
export function copyProject(
  snapshot: Snapshot,
  moved: Project[],
  root: string,
  source: string,
  destination: string,
  nextId: () => string
) {
  const move: ProjectMove = { source, destination, rows: [] };
  const ids = (kind: ProjectMove["rows"][number]["kind"], rows: { id: string }[]) =>
    new Map(
      rows.map(({ id }) => {
        const copy = nextId();
        move.rows.push({ kind, original: id, copy });
        return [id, copy];
      })
    );
  const projects = ids("projects", moved);
  const sections = snapshot.sections.filter((row) => projects.has(row.projectId));
  const sectionIds = ids("sections", sections);
  const tasks = snapshot.tasks.filter((row) => projects.has(row.projectId));
  const taskIds = ids("tasks", tasks);
  const entries = snapshot.timeEntries.filter((row) => taskIds.has(row.taskId));
  const entryIds = ids("timeEntries", entries);
  const attachments = snapshot.attachments.filter((row) => taskIds.has(row.taskId));
  const files = ids("attachments", attachments);
  if (moved.some((row) => row.links?.length) || tasks.some((row) => row.links?.length)) {
    throw new Error("Disconnect linked apps from this project and its tasks before moving it.");
  }
  if (
    snapshot.projects.some(
      ({ id, defaults }) =>
        !projects.has(id) &&
        defaults &&
        ((defaults.projectId && projects.has(defaults.projectId)) ||
          (defaults.sectionId && sectionIds.has(defaults.sectionId)))
    )
  )
    throw new Error("Update the other project's defaults before moving this project.");
  const defaults = (value: TaskDefaults): TaskDefaults => ({
    ...value,
    ...(value.projectId && projects.has(value.projectId)
      ? { projectId: projects.get(value.projectId) }
      : {}),
    ...(value.sectionId && sectionIds.has(value.sectionId)
      ? { sectionId: sectionIds.get(value.sectionId) }
      : {}),
  });
  const put: Change = {
    projects: {
      put: moved.map((row) => ({
        ...row,
        id: mapped(projects, row.id),
        parentId: row.parentId ? mapped(projects, row.parentId) : null,
        defaults: row.defaults ? defaults(row.defaults) : row.defaults,
      })),
    },
    sections: {
      put: sections.map((row) => ({
        ...row,
        id: mapped(sectionIds, row.id),
        projectId: mapped(projects, row.projectId),
      })),
    },
    tasks: {
      put: tasks.map((row) => ({
        ...row,
        id: mapped(taskIds, row.id),
        projectId: mapped(projects, row.projectId),
        parentId: row.parentId ? mapped(taskIds, row.parentId) : null,
        sectionId: row.sectionId ? mapped(sectionIds, row.sectionId) : null,
      })),
    },
    timeEntries: {
      put: entries.map((row) => ({
        ...row,
        id: mapped(entryIds, row.id),
        taskId: mapped(taskIds, row.taskId),
      })),
    },
    attachments: {
      put: attachments.map((row) => ({
        ...row,
        id: mapped(files, row.id),
        taskId: mapped(taskIds, row.taskId),
      })),
    },
  };
  const views = snapshot.views.flatMap((view) => {
    if (!view.id.startsWith("project:")) return [];
    const copy = projects.get(view.id.slice("project:".length));
    if (!copy) return [];
    const board = view.options.board;
    const collapsed = board.collapsed.map((key) => sectionIds.get(key) ?? key);
    return [
      {
        ...view,
        id: `project:${copy}`,
        options: { ...view.options, board: { ...board, collapsed } },
      },
    ];
  });
  if (views.length) put.views = { put: views };
  const settings = snapshot.settings.filter(
    ({ defaults: value }) =>
      (value.projectId && projects.has(value.projectId)) ||
      (value.sectionId && sectionIds.has(value.sectionId))
  );
  if (settings.length) {
    put.settings = { put: settings.map((row) => ({ ...row, defaults: defaults(row.defaults) })) };
  }
  return { move, put, files, projects, id: mapped(projects, root) };
}
