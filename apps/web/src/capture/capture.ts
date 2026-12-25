// Quick capture (`docs/widgets.md`, `docs/capture.md`): text typed outside the app, in the
// Android capture field or the desktop capture window, becomes a task here, read like quick add
// with the normal defaults.

import { parseQuickAdd } from "@taskies/wasm";
import { joinedProjects } from "@web/sync/shares";
import { localDate, localTime } from "@web/views/dates";
import type { Workspace } from "@web/workspace/workspace";

/** Text typed outside the app and when, in epoch milliseconds. */
export type Captured = { text: string; at: number };

/**
 * Adds each captured text as a task; returns how many it added. Dates in the text (`tomorrow`)
 * count from when it was typed, not from now.
 */
export async function addCaptured(workspace: Workspace, items: Captured[]): Promise<number> {
  if (items.length === 0) return 0;
  const joined = joinedProjects(await workspace.deviceAccounts());
  let added = 0;
  for (const { text, at } of items) {
    const typed = new Date(at);
    const { projects, sections, labels } = workspace.getState();
    const parsed = parseQuickAdd(text.trim(), {
      projects,
      sections,
      labels,
      joinedProjects: joined,
      today: localDate(typed),
      now: localTime(typed),
    });
    const title = parsed.fields.title?.trim();
    if (!title) continue;
    await workspace.addTask({ title }, { parsed: parsed.fields, newLabels: parsed.newLabels });
    added += 1;
  }
  return added;
}
