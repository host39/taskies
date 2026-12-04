// A project's tasks grouped under its sections: tasks without a section come first, then each
// section in order (empty sections included, so they can take new tasks).

import type { Section, Task } from "@taskies/wasm";

export type Group = { section: Section | null; tasks: Task[] };

/** The groups of a project page. `sections` are the project's sections, in any order. */
export function groupBySection(tasks: Task[], sections: Section[]): Group[] {
  const ordered = [...sections].sort((a, b) => a.order - b.order);
  const known = new Set(ordered.map((section) => section.id));
  const loose = tasks.filter((task) => task.sectionId === null || !known.has(task.sectionId));
  return [
    { section: null, tasks: loose },
    ...ordered.map((section) => ({
      section,
      tasks: tasks.filter((task) => task.sectionId === section.id),
    })),
  ];
}
