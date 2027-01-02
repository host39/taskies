import { fieldLimits } from "@taskies/wasm";
import { maxInputCodeUnits } from "@web/views/fields";
// The parts of an open task that the side panel and the phone sheet share: its place, its title,
// its fields, its subtasks, and the actions in its menu.

import type { Task } from "@taskies/wasm";
import type { MenuItem } from "@web/components/Menu/Menu";
import { useUi } from "@web/components/Shell/ui";
import { DraftNotice } from "@web/components/TaskDetail/DraftNotice";
import { useTaskDraft } from "@web/components/TaskDetail/draft";
import { type Edits, useSubtasks } from "@web/components/TaskDetail/edits";
import type { useCompletion } from "@web/components/TaskRow/completion";
import { completeAllItems } from "@web/components/TaskRow/completion";
import { TaskToggle } from "@web/components/TaskRow/TaskToggle";
import {
  DueRow,
  LabelsRow,
  PriorityRow,
  ProjectRow,
  RemindersRow,
  RepeatRow,
  StartRow,
} from "@web/components/TaskSheet/rows";
import { useMinute } from "@web/components/Time/useNow";
import { isNative } from "@web/native";
import { useRole, useSync, useSyncState } from "@web/sync/hooks";
import { openExternal } from "@web/sync/return";
import { isJoined, type ListRole } from "@web/sync/shares";
import { colorHex } from "@web/views/colors";
import { agoLabel, dayMonth, localDate } from "@web/views/dates";
import { startsLater } from "@web/views/start";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useRef, useState } from "react";
import {
  LuCalendarCheck2,
  LuCornerLeftUp,
  LuExternalLink,
  LuPlus,
  LuSparkles,
  LuTrash2,
} from "react-icons/lu";

/** "Homelab / Power and Hardware", or the parent task, which opens it. */
export function Place({ task }: { task: Task }) {
  const { projects, sections, tasks } = useWorkspaceState();
  const { openTask } = useUi();
  const parent = tasks.find((item) => item.id === task.parentId);
  if (parent) {
    return (
      <button
        type="button"
        className="inline-flex max-w-full items-center gap-1.5 rounded-sm hover:text-fg"
        onClick={() => openTask(parent.id)}
      >
        <LuCornerLeftUp aria-hidden size={13} className="shrink-0" />
        <span className="sr-only">Parent task: </span>
        <span className="truncate">{parent.title}</span>
      </button>
    );
  }
  const project = projects.find((item) => item.id === task.projectId);
  const section = sections.find((item) => item.id === task.sectionId);
  return (
    <span className="flex items-center gap-1.5">
      <span
        aria-hidden
        className="color-square"
        style={{ background: colorHex(project?.color ?? "") }}
      />
      <span className="truncate">
        {project?.name}
        {section && ` / ${section.name}`}
      </span>
    </span>
  );
}

export function TitleRow({ task }: { task: Task }) {
  const draft = useTaskDraft(task, "title");
  const done = task.completedAt !== null;
  return (
    <div className="min-w-0 flex-1">
      <textarea
        aria-label="Task name"
        placeholder="Task name"
        rows={1}
        className={`block field-sizing-content w-full resize-none bg-transparent text-xl leading-7 font-semibold wrap-anywhere focus-visible:outline-none ${done ? "text-muted line-through" : "text-fg"}`}
        readOnly={draft.readOnly}
        value={draft.value}
        maxLength={maxInputCodeUnits(fieldLimits().title)}
        onChange={(event) => draft.set(event.target.value.replace(/\n/g, " "))}
        onBlur={draft.save}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
      <DraftNotice draft={draft} />
    </div>
  );
}

export function NotesField({ task }: { task: Task }) {
  const draft = useTaskDraft(task, "notes");
  return (
    <>
      <textarea
        aria-label="Description"
        placeholder="Description"
        rows={1}
        className="block field-sizing-content w-full resize-none bg-transparent text-sm leading-6 text-fg wrap-anywhere placeholder:text-muted focus-visible:outline-none max-md:text-base"
        readOnly={draft.readOnly}
        value={draft.value}
        onChange={(event) => draft.set(event.target.value)}
        onBlur={draft.save}
      />
      <DraftNotice draft={draft} />
    </>
  );
}

/**
 * Every field of a task as a row of its name and value. Labels and reminders are the owner's own
 * in a shared list, so others do not get them.
 */
export function Fields({ task, edits }: { task: Task; edits: Edits }) {
  const { today } = useUi();
  const { save } = edits;
  const role = useRole(task.projectId);
  const joined = isJoined(role);
  return (
    <fieldset disabled={role === "viewer"} className="contents">
      <DueRow due={task.due} onChange={(due) => save({ due })} />
      <PriorityRow value={task.priority} onChange={(priority) => save({ priority })} />
      {!joined && (
        <RemindersRow
          reminders={task.reminders ?? []}
          mode={task.reminderMode ?? "once"}
          start={task.start ?? null}
          due={task.due}
          onChange={(reminders, reminderMode) => save({ reminders, reminderMode })}
        />
      )}
      <RepeatRow recurrence={task.recurrence ?? null} due={task.due} onChange={edits.repeat} />
      {!joined && <LabelsRow selected={task.labels} onChange={(labels) => save({ labels })} />}
      <StartRow
        start={task.start ?? null}
        hidden={startsLater(task, today)}
        onChange={(start) => save({ start })}
      />
      <ProjectRow
        projectId={task.projectId}
        sectionId={task.sectionId ?? undefined}
        onPick={edits.move}
      />
    </fieldset>
  );
}

/** The subtasks with their checkboxes (a click opens one), and "Add" with its field. */
export function Subtasks({ task }: { task: Task }) {
  const { openTask } = useUi();
  const { listed, done, total, add } = useSubtasks(task);
  const role = useRole(task.projectId);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) {
      setAdding(false);
      return;
    }
    if (await add(title)) {
      setTitle("");
      field.current?.focus();
    }
  };
  return (
    <section aria-label={total ? `Subtasks, ${done} of ${total} done` : "Subtasks"}>
      <div className="flex items-center justify-between gap-2 py-1.5">
        <h3 className="text-sm font-semibold">
          Subtasks{" "}
          {total > 0 && (
            <span className="font-normal text-muted">
              {done}/{total}
            </span>
          )}
        </h3>
        {role !== "viewer" && (
          <button
            type="button"
            className="outline-button h-7 px-2.5 text-xs"
            aria-label="Add Subtask"
            aria-expanded={adding}
            onClick={() => setAdding(true)}
          >
            <LuPlus aria-hidden size={13} />
            Add
          </button>
        )}
      </div>
      {listed.length > 0 && (
        <ul className="border-t border-line">
          {listed.map((child) => {
            const closed = child.completedAt !== null;
            return (
              <li
                key={child.id}
                className="flex items-center gap-2.5 border-b border-line py-2 text-sm last:border-0 max-md:min-h-12 max-md:text-base"
              >
                <TaskToggle task={child} />
                <button
                  type="button"
                  className={`min-w-0 flex-1 rounded-sm text-left break-words ${closed ? "text-muted line-through" : "text-fg"}`}
                  onClick={() => openTask(child.id)}
                >
                  {child.title}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {adding && (
        <form onSubmit={submit} className="pt-2">
          <input
            ref={field}
            // biome-ignore lint/a11y/noAutofocus: the field appears because the user chose Add
            autoFocus
            aria-label="Subtask name"
            placeholder="Subtask name"
            enterKeyHint="done"
            className="text-field"
            value={title}
            maxLength={maxInputCodeUnits(fieldLimits().title)}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              setTitle("");
              setAdding(false);
            }}
          />
        </form>
      )}
    </section>
  );
}

type ActionsInput = {
  task: Task;
  edits: Edits;
  completion: ReturnType<typeof useCompletion>;
  role: ListRole | undefined;
  onClose: () => void;
  onAsk?: (task: Task) => void;
};

/** An open task's menu: the AI helper, completing it in other ways, and delete. */
export function taskActions({
  task,
  edits,
  completion,
  role,
  onClose,
  onAsk,
}: ActionsInput): MenuItem[] {
  const items: MenuItem[] = [];
  if (onAsk) items.push({ label: "Ask AI", icon: LuSparkles, onSelect: () => onAsk(task) });
  if (role === "viewer") return items;
  items.push(...completeAllItems(completion.blocked, completion.completeAll));
  if (task.recurrence && task.completedAt === null) {
    items.push({
      label: "Complete Forever",
      icon: LuCalendarCheck2,
      onSelect: () => void edits.completeForever(),
    });
  }
  items.push({
    label: "Delete Task",
    icon: LuTrash2,
    danger: true,
    onSelect: () => edits.remove(onClose),
  });
  return items;
}

/** Links to the task in the apps it is linked with. */
export function TaskLinks({ task }: { task: Task }) {
  const sync = useSync();
  const { run } = useUi();
  useSyncState();
  const peers = [
    { title: "Open in Habits", url: sync?.links.url(task) },
    { title: "Open in Milestones", url: sync?.links.milestonesUrl(task) },
  ];
  const linked = peers.filter((peer) => peer.url);
  if (linked.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {linked.map(({ title, url = "" }) => (
        <a
          key={title}
          className="outline-button"
          href={url}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => {
            if (!isNative()) return;
            event.preventDefault();
            void run(() => openExternal(url));
          }}
        >
          <LuExternalLink aria-hidden size={14} />
          {title}
        </a>
      ))}
    </div>
  );
}

/** "Created 2 Dec" and "Changed 1 Hour Ago". */
export function TaskDates({ task }: { task: Task }) {
  const { today } = useUi();
  const now = useMinute();
  return (
    <div className="flex justify-between gap-3 text-xs text-muted">
      <span>Created {dayMonth(localDate(new Date(task.createdAt)), today)}</span>
      <span>Changed {agoLabel(task.updatedAt, now)}</span>
    </div>
  );
}
