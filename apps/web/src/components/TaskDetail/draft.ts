import { parseDuration, type Task, type TaskPatch } from "@taskies/wasm";
import { message, useUi } from "@web/components/Shell/ui";
import { useRole } from "@web/sync/hooks";
import { estimateLabel } from "@web/views/time";
import { useWorkspace } from "@web/workspace/hooks";
import { useEffect, useEffectEvent, useRef, useState } from "react";

type Field = "title" | "notes" | "estimateMinutes";
type Draft = { base: string; text: string };
const SAVE_AFTER_MS = 500;
const saving = new Map<string, Promise<void>>();

function readDraft(key: string): Draft | null {
  try {
    const draft: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      draft &&
      typeof draft === "object" &&
      "base" in draft &&
      typeof draft.base === "string" &&
      "text" in draft &&
      typeof draft.text === "string"
    ) {
      return { base: draft.base, text: draft.text };
    }
  } catch {
    // The editor still works when browser storage is unavailable.
  }
  return null;
}

function writeDraft(key: string, draft: Draft | null): void {
  if (draft) localStorage.setItem(key, JSON.stringify(draft));
  else localStorage.removeItem(key);
}

function fieldText(task: Task, field: Field): string {
  if (field !== "estimateMinutes") return task[field];
  return task.estimateMinutes === undefined ? "" : estimateLabel(task.estimateMinutes);
}

function parseDraft(
  field: Field,
  text: string
): { patch: TaskPatch; shown: string } | { error: string } {
  if (field === "notes") return { patch: { notes: text }, shown: text };
  const trimmed = text.trim();
  if (field === "title") return { patch: { title: trimmed }, shown: trimmed };
  try {
    const minutes = trimmed ? parseDuration(trimmed) : null;
    return {
      patch: { estimateMinutes: minutes },
      shown: minutes === null ? "" : estimateLabel(minutes),
    };
  } catch (reason) {
    return { error: message(reason).replace(/^duration: /, "") };
  }
}

export function useTaskDraft(task: Task, field: Field) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const readOnly = useRole(task.projectId) === "viewer";
  const key = `taskies:task-draft:${task.id}:${task.createdAt}:${field}`;
  const stored = fieldText(task, field);
  const [draft, setDraft] = useState(() => readDraft(key));
  const pending = useRef(draft);
  const [error, setError] = useState<string | null>(null);
  const [recoverable, setRecoverable] = useState(true);
  const conflicted = !readOnly && draft !== null && draft.base !== stored && draft.text !== stored;

  function keep(next: Draft | null, expected = pending.current, replace = false) {
    pending.current = next;
    setDraft(next);
    try {
      // A late save must not remove a newer draft written by a different editor.
      if (replace || JSON.stringify(readDraft(key)) === JSON.stringify(expected)) {
        writeDraft(key, next);
      }
      setRecoverable(true);
    } catch {
      setRecoverable(false);
    }
  }

  function finish(change: Draft, shown: string) {
    const newer = pending.current;
    if (newer === change) keep(null, change);
    else if (newer) keep({ base: shown, text: newer.text }, newer);
  }

  function prepareEdit(change: Draft, latest: string, leaving: boolean) {
    const edit = parseDraft(field, change.text);
    setError("error" in edit ? edit.error : null);
    if ("error" in edit) return;
    const emptyTitle = field === "title" && !edit.shown;
    // Keep in-progress spacing while typing, even when the saved field trims it.
    if (!leaving && (edit.shown !== change.text || emptyTitle)) return;
    if (edit.shown === latest || emptyTitle) {
      keep(null, change);
      return;
    }
    return edit;
  }

  async function commit(leaving: boolean) {
    const current = workspace.task(task.id);
    const change = pending.current;
    if (!current || !change) return;
    const latest = fieldText(current, field);
    const edit = prepareEdit(change, latest, leaving);
    if (!edit || change.base !== latest) return;
    if (await run(() => workspace.updateTask(task.id, edit.patch))) finish(change, edit.shown);
  }

  async function save(leaving: boolean) {
    if (readOnly || !pending.current) return;
    const active = saving.get(task.id);
    const write = active ? active.then(() => commit(leaving)) : commit(leaving);
    saving.set(task.id, write);
    try {
      await write;
    } finally {
      if (saving.get(task.id) === write) saving.delete(task.id);
    }
  }

  const flush = useEffectEvent((leaving: boolean) => void save(leaving));
  useEffect(() => {
    if (!draft || readOnly) return;
    const timeout = window.setTimeout(() => flush(false), SAVE_AFTER_MS);
    return () => window.clearTimeout(timeout);
  }, [draft, readOnly]);

  useEffect(() => {
    const hide = () => {
      if (document.visibilityState === "hidden") leave();
    };
    const leave = () => flush(true);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);

  return {
    value: readOnly ? stored : (draft?.text ?? stored),
    readOnly,
    conflicted,
    error: error ?? (!recoverable && draft ? "Keep this page open until your edit saves." : null),
    set: (text: string) => {
      setError(null);
      const base = pending.current?.base ?? stored;
      if (text === base && !saving.has(task.id)) keep(null);
      else keep({ base, text }, pending.current, true);
    },
    save: () => save(true),
    discard: () => {
      setError(null);
      keep(null);
    },
    apply: () => {
      if (pending.current) {
        keep({ ...pending.current, base: stored }, pending.current, true);
        void save(true);
      }
    },
  };
}

export type TaskDraft = ReturnType<typeof useTaskDraft>;
