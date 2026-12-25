// A new task before it is saved: the typed title (with quick-add syntax), the fields the user
// picked, and what the domain makes of them. The compact editor and the phone sheet share it.

import {
  type Context,
  type Label,
  type NewTask,
  type Project,
  parseQuickAdd,
  type QuickAdd,
  resolveDefaults,
  type Section,
  type Span,
  type Task,
  type TaskDefaults,
  type Token,
  type Typed,
} from "@taskies/wasm";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { SETTINGS } from "@web/store/types";
import { useSyncState } from "@web/sync/hooks";
import { joinedProjects } from "@web/sync/shares";
import { localTime } from "@web/views/dates";
import { shiftIgnored, toContext } from "@web/views/quickadd";
import { useWorkspaceState } from "@web/workspace/hooks";
import type { Workspace } from "@web/workspace/workspace";
import { useMemo, useState } from "react";

/** What the user entered: the title text, highlights kept as text, and picked fields. */
export type Draft = { text: string; ignored: Span[]; typed: Typed };

/** What a draft becomes: the parsed title and the task's fields with every default applied. */
export type Reading = {
  parsed: QuickAdd;
  fields: NewTask;
  title: string;
  context: Context;
  typed: Typed;
};

type Catalog = {
  projects: Project[];
  sections: Section[];
  joinedProjects?: string[];
  labels: Label[];
  /** The global task defaults (Settings). */
  global: TaskDefaults;
};

export const EMPTY: Draft = { text: "", ignored: [], typed: {} };

/** Reads a draft through the domain: quick-add syntax first, then the view, project and global defaults. */
export function readDraft(
  draft: Draft,
  defaults: Defaults,
  catalog: Catalog,
  today: string,
  now: string
): Reading {
  const { projects, sections, labels, global } = catalog;
  const { typed } = draft;
  const context = toContext(defaults);
  const parsed = parseQuickAdd(draft.text, {
    projects,
    sections,
    labels,
    today,
    now,
    projectId: typed.projectId ?? context.projectId,
    ignore: draft.ignored,
    joinedProjects: catalog.joinedProjects,
  });
  const fields = resolveDefaults(
    { global, context, parsed: parsed.fields, typed },
    { projects, sections, labels },
    today
  );
  return { parsed, fields, title: parsed.fields.title ?? "", context, typed };
}

/**
 * Saves a read draft and its subtasks together. Resolves to the new parent task.
 */
export async function saveDraft(
  workspace: Workspace,
  reading: Reading,
  subtasks: string[] = []
): Promise<Task> {
  const { typed, title, context, parsed } = reading;
  return workspace.addTask(
    { ...typed, title },
    { context, parsed: parsed.fields, newLabels: parsed.newLabels, subtasks }
  );
}

/** A draft in React state, read on every change. */
export function useDraft(defaults: Defaults) {
  const state = useWorkspaceState();
  const { projects, sections, labels, settings } = state;
  const { today } = useUi();
  const { accounts } = useSyncState();
  const [draft, setDraft] = useState<Draft>(EMPTY);

  const reading = useMemo(
    () =>
      readDraft(
        draft,
        defaults,
        {
          projects,
          sections,
          labels,
          joinedProjects: joinedProjects(accounts),
          global: settings.find((row) => row.id === SETTINGS)?.defaults ?? {},
        },
        today,
        localTime(new Date())
      ),
    [draft, defaults, projects, sections, labels, settings, today, accounts]
  );

  return {
    ...reading,
    text: draft.text,
    /** A new title text; highlights kept as text move with the edit. */
    edit: (text: string) =>
      setDraft((current) => ({
        ...current,
        text,
        ignored: shiftIgnored(current.text, text, current.ignored),
      })),
    /** Fields the user picked; they win over the title's syntax and the defaults. */
    change: (patch: Typed) =>
      setDraft((current) => ({ ...current, typed: { ...current.typed, ...patch } })),
    /** Keeps a recognised token as plain text. */
    ignore: (token: Token) =>
      setDraft((current) => ({
        ...current,
        ignored: [...current.ignored, { start: token.start, end: token.end }],
      })),
    clear: () => setDraft(EMPTY),
  };
}
