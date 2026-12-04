// Projects as the sidebar's nested tree, and the choices of the "Move to" dialog.

import type { Project } from "@taskies/wasm";

/** A sidebar row: the project, how deep it is nested, and how many sub-projects it has. */
export type ProjectRow = { project: Project; depth: number; children: number };

/**
 * The sidebar's rows, parents before children, siblings by order. The Inbox is left out; so are
 * the sub-projects of a collapsed project, and every project in `hidden` with its sub-projects.
 */
export function projectRows(
  projects: Project[],
  collapsed: ReadonlySet<string> = new Set(),
  hidden: ReadonlySet<string> = new Set()
): ProjectRow[] {
  const own = projects.filter((project) => !project.inbox);
  const ids = new Set(own.map((project) => project.id));
  const children = new Map<string | null, Project[]>();
  for (const project of [...own].sort((a, b) => a.order - b.order)) {
    const parent = project.parentId && ids.has(project.parentId) ? project.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), project]);
  }
  const rows: ProjectRow[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const project of children.get(parent) ?? []) {
      if (seen.has(project.id) || hidden.has(project.id)) continue;
      seen.add(project.id);
      rows.push({ project, depth, children: children.get(project.id)?.length ?? 0 });
      if (!collapsed.has(project.id)) walk(project.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

/** Where "Move to" can put a project: the top level (`null`) or another project. */
export function moveTargets(
  projects: Project[],
  id: string
): { id: string | null; name: string }[] {
  const rows = projectRows(projects).filter((row) => row.project.id !== id);
  return [
    { id: null, name: "Top level" },
    ...rows.map((row) => ({
      id: row.project.id,
      name: `${"  ".repeat(row.depth)}${row.project.name}`,
    })),
  ];
}

/** The choices of a project picker: the Inbox first, then the tree with nested names. */
export function projectOptions(projects: Project[]): { id: string; name: string }[] {
  const inbox = projects.filter((project) => project.inbox);
  return [
    ...inbox.map((project) => ({ id: project.id, name: project.name })),
    ...projectRows(projects).map((row) => ({
      id: row.project.id,
      name: `${"  ".repeat(row.depth)}${row.project.name}`,
    })),
  ];
}
