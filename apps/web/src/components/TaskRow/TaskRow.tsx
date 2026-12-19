import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type Due, describeRecurrence, type Task } from "@taskies/wasm";
import { Menu, type MenuItem } from "@web/components/Menu/Menu";
import { toggleCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { completeAllItems, useCompletion } from "@web/components/TaskRow/completion";
import { useCompact } from "@web/components/TaskRow/density";
import { type Swipe, swipeAction, useSwipe } from "@web/components/TaskRow/swipe";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { DateDialog } from "@web/components/TaskSheet/DateDialog";
import { SpentMark, useSpentShown } from "@web/components/Time/SpentMark";
import { timerItems } from "@web/components/Time/timerItems";
import { reducedMotion } from "@web/motion";
import { colorHex } from "@web/views/colors";
import { dueLabel, shortDate } from "@web/views/dates";
import { dragId } from "@web/views/drag";
import { pickLabels } from "@web/views/labels";
import { indent, outdent } from "@web/views/order";
import { dueTone, type Tone } from "@web/views/select";
import { startsLater } from "@web/views/start";
import { progress } from "@web/views/tree";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import type { Workspace } from "@web/workspace/workspace";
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
  LuCheck,
  LuChevronDown,
  LuCornerDownRight,
  LuGripVertical,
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
    { label: "Complete Forever", icon: LuCalendarCheck2, onSelect: act.forever },
    { label: "Remove Repeat", icon: LuRepeat, onSelect: act.remove },
  ];
}

/**
 * The title's colour: struck through when done, muted while it starts later. A recurring task is
 * never struck through: completing it moves it to its next date.
 */
function titleTone(done: boolean, later: boolean, repeats: boolean): string {
  if (done) return repeats ? "text-muted" : "text-muted line-through";
  return later ? "text-muted" : "text-fg";
}

/** A new due date: keeping the time moves the start date along, as a calendar drop does. */
function moveDue(workspace: Workspace, task: Task, due: Due | null): Promise<unknown> {
  if (due && due.time === (task.due?.time ?? null))
    return workspace.rescheduleTask(task.id, due.date);
  return workspace.updateTask(task.id, { due });
}

/** A subtask's indentation, in place of the row's negative left margin. */
function indentation(depth: number): CSSProperties {
  return depth ? { marginLeft: `calc(${depth * INDENT}px - 0.5rem)` } : {};
}

/** The row's position while swiped; it slides back unless reduced motion is on. */
function slide(indent: CSSProperties, offset: number, moving: boolean): CSSProperties {
  return {
    ...indent,
    transform: offset ? `translateX(${offset}px)` : undefined,
    transition:
      moving || reducedMotion() ? "none" : "transform 200ms ease-out, background-color 150ms",
  };
}

/** Row padding by density: roomier on touch screens, tighter in compact lists. */
function rowPadding(compact: boolean): string {
  return compact ? "py-1 pointer-coarse:py-2" : "py-2 pointer-coarse:py-3";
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
  const completion = useCompletion(task);
  const [scheduling, setScheduling] = useState(false);
  const swipe = useSwipe(
    (action) => (action === "complete" ? toggle() : setScheduling(true)),
    !drag?.dragging
  );

  useEffect(() => () => clearTimeout(timer.current), []);

  const toggle = () => {
    if (ticking) return;
    // A parent that open subtasks hold back cannot be completed: skip the tick so the reason and
    // "Complete all" show at once.
    if (done || reducedMotion() || completion.blocked > 0) {
      completion.toggle();
      return;
    }
    setTicking(true);
    timer.current = setTimeout(() => {
      setTicking(false);
      completion.toggle();
    }, TICK_MS);
  };

  const schedule = (due: Due | null) => {
    setScheduling(false);
    run(() => moveDue(workspace, task, due));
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
        label: "Make Subtask",
        icon: LuIndentIncrease,
        disabled: !canIndent,
        onSelect: () => nest(true),
      },
      {
        label: "Move Out",
        icon: LuIndentDecrease,
        disabled: !canOutdent,
        onSelect: () => nest(false),
      }
    );
  }
  items.push(
    ...completeAllItems(completion.blocked, completion.completeAll),
    ...repeatItems(task, {
      forever: () => run(() => workspace.completeForever(task.id)),
      remove: () => run(() => workspace.setRecurrence(task.id, null)),
    })
  );
  items.push(
    { label: "Schedule", icon: LuCalendar, onSelect: () => setScheduling(true) },
    ...timerItems(workspace, run, task.id),
    {
      label: "Delete",
      icon: LuTrash2,
      danger: true,
      onSelect: () => run(() => workspace.deleteTask(task.id)),
    }
  );
  const indentStyle = indentation(depth);

  return (
    <li
      ref={drag?.ref}
      style={drag?.style}
      className={`group/row relative ${drag?.dragging ? "opacity-40" : ""} ${swipe.offset ? "overflow-x-clip" : ""}`}
      {...drag?.listeners}
      onKeyDown={onKeyDown}
    >
      {swipe.offset !== 0 && (
        <SwipeBack offset={swipe.offset} width={swipe.width} done={done} style={indentStyle} />
      )}
      <div
        className={`task-row relative flex touch-pan-y touch-pinch-zoom items-start gap-3 ${rowPadding(compact)} ${swipe.offset ? "bg-canvas" : ""}`}
        style={slide(indentStyle, swipe.offset, swipe.moving)}
        {...swipe.handlers}
      >
        {drag?.line && (
          <span
            aria-hidden
            className={`absolute inset-x-2 h-0.5 rounded bg-accent ${drag.line === "before" ? "-top-px" : "-bottom-px"}`}
          />
        )}
        {drag && (
          <button
            ref={drag.handle}
            type="button"
            className="drag-handle absolute top-2.5 -left-[36px]"
            {...drag.attributes}
            aria-label={`Move ${task.title}`}
          >
            <LuGripVertical aria-hidden size={16} />
          </button>
        )}
        {subtasks > 0 && (
          <button
            type="button"
            className="absolute top-2 -left-[14px] inline-flex size-5 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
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
          recurring={task.recurrence != null}
          blocked={completion.blocked}
          hasSubtasks={completion.hasSubtasks}
          onToggle={toggle}
          className="mt-[3px] pointer-coarse:mt-px"
        />
        <button
          type="button"
          className="min-w-0 flex-1 rounded-sm text-left"
          onClick={() => openTask(task.id)}
        >
          <span className="flex flex-wrap items-start gap-x-2">
            <span
              className={`min-w-0 flex-1 basis-40 text-sm leading-6 break-words pointer-coarse:text-base ${titleTone(done, later, !!task.recurrence)}`}
            >
              {task.title}
            </span>
            <DueMark task={task} />
          </span>
          {task.notes && !compact && (
            <span className="block truncate text-xs leading-5 text-muted">{task.notes}</span>
          )}
          <TaskMeta task={task} project={project} parent={parent} due={false} />
        </button>
        <Menu
          label={`Options for ${task.title}`}
          items={items}
          className="-my-0.5 pointer-coarse:text-faint pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:focus-visible:opacity-100 pointer-fine:aria-expanded:opacity-100"
        />
      </div>
      {scheduling && (
        <DateDialog
          open
          label="Due date"
          value={task.due}
          onSave={schedule}
          onClose={() => setScheduling(false)}
        />
      )}
    </li>
  );
}

const SWIPE_LABEL: Record<Swipe, { icon: typeof LuCheck; className: string }> = {
  complete: { icon: LuCheck, className: "justify-start bg-today text-canvas" },
  schedule: { icon: LuCalendar, className: "justify-end bg-accent text-accent-fg" },
};

/**
 * What shows behind a row while it is swiped: green with a tick to the right, the accent with a
 * calendar to the left. The label grows stronger as the swipe nears the point where it acts.
 */
function SwipeBack({
  offset,
  width,
  done,
  style,
}: {
  offset: number;
  width: number;
  done: boolean;
  style: CSSProperties;
}) {
  const action: Swipe = offset > 0 ? "complete" : "schedule";
  const { icon: Icon, className } = SWIPE_LABEL[action];
  const ready = swipeAction(offset, width) !== null;
  const text = action === "schedule" ? "Schedule" : done ? "Reopen" : "Complete";
  return (
    <div
      aria-hidden
      className={`absolute inset-y-0 -left-2 -right-2 flex items-center gap-2 rounded-lg px-4 text-sm font-semibold ${className}`}
      style={style}
    >
      <span
        className={`inline-flex items-center gap-2 transition-opacity ${ready ? "opacity-100" : "opacity-60"}`}
      >
        <Icon size={18} />
        {text}
      </span>
    </div>
  );
}

/** The due date (and time) as a short label, toned by urgency, with a repeat icon. */
function DueMark({ task }: { task: Task }) {
  const { today } = useUi();
  if (!task.due) return null;
  const done = task.completedAt !== null;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 text-xs leading-6 ${done ? "text-muted" : TONE_CLASS[dueTone(task, today)]}`}
    >
      {dueLabel(task.due, today)}
      {task.recurrence && <RepeatMark summary={describeRecurrence(task.recurrence, task.due)} />}
    </span>
  );
}

/**
 * The line under a title: the project and labels as chips, then subtask progress, the start date,
 * time spent, attachments, and the parent. Task rows show the due date on the title line
 * (`due={false}`); board cards show it here.
 */
export function TaskMeta({
  task,
  project,
  parent,
  due = true,
}: Pick<TaskRowProps, "task" | "project" | "parent"> & { due?: boolean }) {
  const { tasks, labels, attachments } = useWorkspaceState();
  const { today } = useUi();
  const files = attachments.filter((attachment) => attachment.taskId === task.id).length;
  const steps = progress(tasks, task.id);
  const chips = pickLabels(labels, task.labels);
  const later = startsLater(task, today);
  const timed = useSpentShown(task);
  const parts = [
    steps.total > 0,
    due && task.due,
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
    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5">
      {due && <DueMark task={task} />}
      {project && <ProjectChip project={project} />}
      {chips.map((label) => (
        <span key={label.id} className="task-chip bg-hover text-muted">
          <LuTag aria-hidden size={11} style={{ color: colorHex(label.color) }} />
          {label.name}
        </span>
      ))}
      {steps.total > 0 && (
        <span className="inline-flex items-center gap-1 text-muted">
          <LuListTree aria-hidden size={12} />
          <span className="sr-only">Subtasks done: </span>
          {`${steps.done}/${steps.total}`}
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
      {parent && (
        <span className="inline-flex min-w-0 items-center gap-1 text-muted">
          <LuCornerDownRight aria-hidden size={12} className="shrink-0" />
          <span className="sr-only">Subtask of </span>
          <span className="max-w-40 truncate">{parent}</span>
        </span>
      )}
    </span>
  );
}

/** The project as a chip: tinted with its colour, or neutral with an inbox icon for the Inbox. */
function ProjectChip({ project }: { project: NonNullable<TaskRowProps["project"]> }) {
  if (project.inbox) {
    return (
      <span className="task-chip bg-hover text-muted">
        <LuInbox aria-hidden size={11} />
        {project.name}
      </span>
    );
  }
  const color = colorHex(project.color);
  return (
    <span
      className="task-chip text-fg"
      style={{ backgroundColor: `color-mix(in srgb, ${color} 16%, transparent)` }}
    >
      <span
        aria-hidden
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: color }}
      />
      {project.name}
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
