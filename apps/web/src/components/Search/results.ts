// What the search dialog lists for a few words: matching tasks (the domain's search), then the
// projects, labels and saved filters whose name holds the words.

import { searchTasks, type Task } from "@taskies/wasm";
import { filterPath, labelPath, projectPath } from "@web/routes/path";
import type { Snapshot } from "@web/store/types";
import { runOptions } from "@web/views/filters";

/** How many of each kind the dialog lists; "Show All Results" opens the rest. */
const TASKS = 8;
const PLACES = 4;

export type Place = {
  kind: "Project" | "Label" | "Filter";
  id: string;
  name: string;
  color: string;
  to: string;
};

export type Results = { tasks: Task[]; places: Place[]; total: number };

export function searchAll(query: string, state: Snapshot, today: string): Results {
  const words = query.trim();
  if (!words) return { tasks: [], places: [], total: 0 };
  const ids = searchTasks(words, state, runOptions(today));
  const byId = new Map(state.tasks.map((task) => [task.id, task]));
  const tasks = ids.map((id) => byId.get(id)).filter((task): task is Task => task !== undefined);
  const needle = words.toLowerCase();
  const pick = (
    kind: Place["kind"],
    rows: { id: string; name: string; color: string }[],
    to: (id: string) => string
  ): Place[] =>
    rows
      .filter((row) => row.name.toLowerCase().includes(needle))
      .slice(0, PLACES)
      .map(({ id, name, color }) => ({ kind, id, name, color, to: to(id) }));
  return {
    tasks: tasks.slice(0, TASKS),
    total: tasks.length,
    places: [
      ...pick(
        "Project",
        state.projects.filter((project) => !project.inbox),
        projectPath
      ),
      ...pick("Label", state.labels, labelPath),
      ...pick("Filter", state.filters, filterPath),
    ],
  };
}
