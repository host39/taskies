import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { describeRecurrence, type Task } from "@taskies/wasm";
import { Menu, type MenuItem } from "@web/components/Menu/Menu";
import { toggleCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { useCompact } from "@web/components/TaskRow/density";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { SpentMark, useSpentShown } from "@web/components/Time/SpentMark";
import { timerItems } from "@web/components/Time/timerItems";
import { colorHex } from "@web/views/colors";
import { dueLabel, shortDate } from "@web/views/dates";
import { dragId } from "@web/views/drag";
import { pickLabels } from "@web/views/labels";
import { indent, outdent } from "@web/views/order";
import { dueTone, type Tone } from "@web/views/select";
import { startsLater } from "@web/views/start";
import { progress } from "@web/views/tree";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import {
  type CSSProperties,
  type KeyboardEvent,
  type Ref,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  LuCalendar,
  LuCalendarCheck2,
  LuChevronDown,
  LuCornerDownRight,
  LuGripVertical,
  LuHash,
  LuHourglass,
  LuInbox,
  LuIndentDecrease,
  LuIndentIncrease,
  LuListTree,
  LuPaperclip,
  LuRepeat,
  LuTag,
  LuTrash2,
} from "react-icons/lu";

const TONE_CLASS: Record<Tone, string> = {
  overdue: "text-overdue",
  today: "text-today",
  later: "text-muted",
};

/** How long the tick shows before a completed task leaves the list. */
const TICK_MS = 280;

/** Indentation per subtask level, in pixels. */
export const INDENT = 28;

export type TaskRowProps = {
  task: Task;
  /** Subtask level in a nested list (0 at the top). */
  depth?: number;
  /** How many listed subtasks the row has; a chevron collapses them. */
  subtasks?: number;
  collapsed?: boolean;
  /** The project, when the list mixes projects. */
  project?: { name: string; inbox: boolean; color: string };
  /** The parent task's title, in flat lists that show subtasks on their own. */
  parent?: string;
  /** The row can be dragged and indented (project and Inbox lists). */
  sortable?: boolean;
};

type Drag = {
  ref: Ref<HTMLLIElement>;
  handle: Ref<HTMLButtonElement>;
  style: CSSProperties;
  attributes: DraggableAttributes;
  listeners: DraggableSyntheticListeners;
  dragging: boolean;
  /** Where a drop from another group would land: a line above or below the row. */
  line: "before" | "after" | null;
};

function reducedMotion(): boolean {
  return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** One task: a round checkbox tinted by priority, the title, and its details. */
export function TaskRow(props: TaskRowProps) {
  return props.sortable ? <SortableRow {...props} /> : <Row {...props} />;
}

function SortableRow(props: TaskRowProps) {
  const sortable = useSortable({
    id: dragId("task", props.task.id),
    data: { type: "task", id: props.task.id, label: props.task.title },
  });
  // A drop from another group does not shift rows (see `groupStrategy`), so the row it is
  // over shows a line where the task will go.
  const across = sortable.isOver && !sortable.isDragging && !sortable.transform;
  const line = across ? (sortable.activeIndex < sortable.index ? "after" : "before") : null;
  return (
    <Row
      {...props}
      drag={{
        line,
        ref: sortable.setNodeRef,
        handle: sortable.setActivatorNodeRef,
        style: {
          transform: CSS.Translate.toString(sortable.transform),
          transition: sortable.transition,
        },
        attributes: sortable.attributes,
        listeners: sortable.listeners,
        dragging: sortable.isDragging,
      }}
    />
  );
}

/** "Complete forever" and "Remove repeat" for an open recurring task. */
function repeatItems(task: Task, act: { forever: () => void; remove: () => void }): MenuItem[] {
  if (!task.recurrence || task.completedAt !== null) return [];
  return [
    { label: "Complete forever", icon: LuCalendarCheck2, onSelect: act.forever },
    { label: "Remove repeat", icon: LuRepeat, onSelect: act.remove },
  ];
}

/** The title's colour: struck through when done, muted while it starts later. */
function titleTone(done: boolean, later: boolean): string {
  if (done) return "text-muted line-through";
  return later ? "text-muted" : "text-fg";
}

function Row({
  task,
  depth = 0,
  subtasks = 0,
  collapsed = false,
  project,
  parent,
  sortable = false,
  drag,
}: TaskRowProps & { drag?: Drag }) {
  const workspace = useWorkspace();
  const { tasks } = useWorkspaceState();
  const { openTask, run, today } = useUi();
  const compact = useCompact();
  const [ticking, setTicking] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const done = task.completedAt !== null;
  const later = startsLater(task, today);
  const canIndent = sortable && indent(tasks, task.id) !== null;
  const canOutdent = sortable && task.parentId !== null;

  useEffect(() => () => clearTimeout(timer.current), []);

  const toggle = () => {
    if (ticking) return;
    if (done || reducedMotion()) {
      run(() => workspace.toggleTask(task.id));
      return;
    }
    setTicking(true);
    timer.current = setTimeout(() => {
      setTicking(false);
      run(() => workspace.toggleTask(task.id));
    }, TICK_MS);
  };

  const nest = (inward: boolean) => {
    const target = inward ? indent(tasks, task.id) : outdent(tasks, task.id);
    if (target) run(() => workspace.moveTask(task.id, target));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    drag?.listeners?.onKeyDown?.(event);
    if (!sortable || event.defaultPrevented || event.altKey) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.key === "]" || event.key === "[") {
      event.preventDefault();
      nest(event.key === "]");
    }
  };

  const items: MenuItem[] = [];
  if (sortable) {
    items.push(
      {
        label: "Make subtask of the task above",
        icon: LuIndentIncrease,
        disabled: !canIndent,
        onSelect: () => nest(true),
      },
      {
        label: "Move out of parent",
        icon: LuIndentDecrease,
        disabled: !canOutdent,
        onSelect: () => nest(false),
      }
    );
  }
  items.push(
    ...repeatItems(task, {
      forever: () => run(() => workspace.completeForever(task.id)),
      remove: () => run(() => workspace.setRecurrence(task.id, null)),
    })
  );
  items.push(...timerItems(workspace, run, task.id), {
    label: "Delete",
    icon: LuTrash2,
    danger: true,
    onSelect: () => run(() => workspace.deleteTask(task.id)),
  });

  return (
    <li
      ref={drag?.ref}
      style={drag?.style}
      className={`group/row relative ${drag?.dragging ? "opacity-40" : ""}`}
      {...drag?.listeners}
      onKeyDown={onKeyDown}
    >
      <div
        className={`relative flex items-start gap-3 border-b border-line ${compact ? "py-1" : "py-2"}`}
        style={depth ? { marginLeft: depth * INDENT } : undefined}
      >
        {drag?.line && (
          <span
            aria-hidden
            className={`absolute inset-x-0 h-0.5 rounded bg-accent ${drag.line === "before" ? "-top-px" : "-bottom-px"}`}
          />
        )}
        {drag && (
          <button
            ref={drag.handle}
            type="button"
            className="drag-handle absolute top-2.5 -left-[44px]"
            {...drag.attributes}
            aria-label={`Move ${task.title}`}
          >
            <LuGripVertical aria-hidden size={16} />
          </button>
        )}
        {subtasks > 0 && (
          <button
            type="button"
            className="absolute top-2 -left-[22px] inline-flex size-5 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
            aria-expanded={!collapsed}
            aria-label={`${collapsed ? "Show" : "Hide"} subtasks of ${task.title}`}
            onClick={() => toggleCollapsed(`task:${task.id}`)}
          >
            <LuChevronDown
              aria-hidden
              size={16}
              className={`transition-transform ${collapsed ? "-rotate-90" : ""}`}
            />
          </button>
        )}
        <TaskCheck
          title={task.title}
          checked={done}
          ticking={ticking}
          priority={task.priority}
          onToggle={toggle}
          className={compact ? "mt-[2px]" : "mt-[3px]"}
        />
        <button
          type="button"
          className="min-w-0 flex-1 rounded-sm text-left"
          onClick={() => openTask(task.id)}
        >
          <span className={`block text-sm leading-6 break-words ${titleTone(done, later)}`}>
            {task.title}
          </span>
          {task.notes && !compact && (
            <span className="block truncate text-xs leading-5 text-muted">{task.notes}</span>
          )}
          <TaskMeta task={task} project={project} parent={parent} />
        </button>
        <Menu
          label={`Options for ${task.title}`}
          items={items}
          className="-my-0.5 md:opacity-0 md:group-hover/row:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
        />
      </div>
    </li>
  );
}

/**
 * The line under a title: subtask progress, due date, time, attachments, labels, and the parent
 * and project. Task rows and board cards share it.
 */
export function TaskMeta({
  task,
  project,
  parent,
}: Pick<TaskRowProps, "task" | "project" | "parent">) {
  const { tasks, labels, attachments } = useWorkspaceState();
  const { today } = useUi();
  const files = attachments.filter((attachment) => attachment.taskId === task.id).length;
  const done = task.completedAt !== null;
  const steps = progress(tasks, task.id);
  const chips = pickLabels(labels, task.labels);
  const later = startsLater(task, today);
  const timed = useSpentShown(task);
  const parts = [
    steps.total > 0,
    task.due,
    chips.length > 0,
    project,
    parent,
    later,
    timed,
    files > 0,
  ];
  if (!parts.some(Boolean)) {
    return null;
  }
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs leading-5">
      {steps.total > 0 && (
        <span className="inline-flex items-center gap-1 text-muted">
          <LuListTree aria-hidden size={12} />
          <span className="sr-only">Subtasks done: </span>
          {`${steps.done}/${steps.total}`}
        </span>
      )}
      {task.due && (
        <span
          className={`inline-flex items-center gap-1 ${done ? "text-muted" : TONE_CLASS[dueTone(task, today)]}`}
        >
          <LuCalendar aria-hidden size={12} />
          {dueLabel(task.due, today)}
          {task.recurrence && (
            <RepeatMark summary={describeRecurrence(task.recurrence, task.due)} />
          )}
        </span>
      )}
      {later && task.start && (
        <span className="inline-flex items-center gap-1 text-muted">
          <LuHourglass aria-hidden size={12} />
          Starts {shortDate(task.start.date, today)}
        </span>
      )}
      {timed && <SpentMark task={task} />}
      <FilesMark count={files} />
      {chips.map((label) => (
        <span key={label.id} className="inline-flex items-center gap-1 text-muted">
          <LuTag aria-hidden size={12} style={{ color: colorHex(label.color) }} />
          {label.name}
        </span>
      ))}
      {(project || parent) && (
        <span className="ml-auto inline-flex min-w-0 items-center gap-1 text-muted">
          {parent && (
            <span className="inline-flex min-w-0 items-center gap-1">
              <LuCornerDownRight aria-hidden size={12} className="shrink-0" />
              <span className="sr-only">Subtask of </span>
              <span className="max-w-40 truncate">{parent}</span>
            </span>
          )}
          {parent && project && <span aria-hidden>·</span>}
          {project && (
            <span className="inline-flex items-center gap-1">
              {project.name}
              {project.inbox ? (
                <LuInbox aria-hidden size={12} />
              ) : (
                <LuHash
                  aria-hidden
                  size={12}
                  style={project.color ? { color: colorHex(project.color) } : undefined}
                />
              )}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

/** A paperclip with the number of attached files; nothing without any. */
function FilesMark({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span className="inline-flex items-center gap-1 text-muted">
      <LuPaperclip aria-hidden size={12} />
      <span className="sr-only">Attachments: </span>
      {count}
    </span>
  );
}

/** The small repeat icon after a recurring task's due date; the summary is its tooltip. */
function RepeatMark({ summary }: { summary: string }) {
  return (
    <span className="inline-flex items-center" title={summary}>
      <LuRepeat aria-hidden size={11} />
      <span className="sr-only">{`, repeats ${summary}`}</span>
    </span>
  );
}
