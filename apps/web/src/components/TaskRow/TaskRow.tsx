import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type Attachment, describeRecurrence, type Task } from "@taskies/wasm";
import { Menu, type MenuItem } from "@web/components/Menu/Menu";
import { toggleCollapsed } from "@web/components/Shell/collapsed";
import { OpenTaskContext, useUi } from "@web/components/Shell/ui";
import { completeAllItems, useCompletion } from "@web/components/TaskRow/completion";
import { useCompact } from "@web/components/TaskRow/density";
import { SourceTag, useSource, useWaiting } from "@web/components/TaskRow/source";
import { type Swipe, swipeAction, useSwipe } from "@web/components/TaskRow/swipe";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { useTaskKeys } from "@web/components/TaskRow/useTaskKeys";
import { SpentMark, useSpentShown } from "@web/components/Time/SpentMark";
import { timerItems } from "@web/components/Time/timerItems";
import { reducedMotion } from "@web/motion";
import { useRole } from "@web/sync/hooks";
import { colorHex } from "@web/views/colors";
import { dueDateTime, dueLabel, shortDate } from "@web/views/dates";
import { dragId } from "@web/views/drag";
import { pickLabels } from "@web/views/labels";
import { indent, indentTargets, outdent } from "@web/views/order";
import { dueTone, type Tone } from "@web/views/select";
import { startsLater } from "@web/views/start";
import { runningEntry } from "@web/views/time";
import { progress } from "@web/views/tree";
import { useWorkspace, useWorkspaceValue } from "@web/workspace/hooks";
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  type Ref,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  LuBell,
  LuCalendar,
  LuCalendarCheck2,
  LuCheck,
  LuChevronDown,
  LuCloudUpload,
  LuCornerDownRight,
  LuCornerLeftUp,
  LuGripVertical,
  LuHourglass,
  LuInbox,
  LuIndentDecrease,
  LuIndentIncrease,
  LuPaperclip,
  LuRepeat,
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
export const TaskRow = memo(function TaskRow(props: TaskRowProps) {
  return props.sortable ? <SortableRow {...props} /> : <Row {...props} />;
});

function SortableRow(props: TaskRowProps) {
  const viewOnly = useRole(props.task.projectId) === "viewer";
  const sortable = useSortable({
    disabled: { draggable: viewOnly },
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

/** A subtask's indentation, inside its bordered row. */
function indentation(depth: number): CSSProperties {
  return depth ? { paddingLeft: `calc(${depth * INDENT}px + 0.625rem)` } : {};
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
  return compact ? "py-1.5 pointer-coarse:py-2" : "py-2 pointer-coarse:py-3";
}

function useCompletionTick(task: Task, completion: ReturnType<typeof useCompletion>) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const [ticking, setTicking] = useState(false);
  const pending = useRef<(() => void) | null>(null);

  useEffect(() => () => pending.current?.(), []);

  const toggle = () => {
    if (pending.current) return;
    if (
      task.completedAt !== null ||
      reducedMotion() ||
      completion.blocked > 0 ||
      (task.recurrence && !task.due)
    ) {
      void completion.toggle();
      return;
    }

    setTicking(true);
    const complete = () => {
      pending.current = null;
      clearTimeout(timer);
      const occurrence = task.recurrence && task.due ? dueDateTime(task.due) : undefined;
      void run(() => workspace.completeOccurrence(task.id, occurrence));
    };
    const timer = setTimeout(() => {
      setTicking(false);
      complete();
    }, TICK_MS);
    pending.current = complete;
  };

  return { ticking, toggle };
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
  const { openTask, run, today, deleteRecords } = useUi();
  const compact = useCompact();
  const done = task.completedAt !== null;
  const later = startsLater(task, today);
  const viewOnly = useRole(task.projectId) === "viewer";
  const canIndent = useWorkspaceValue(({ tasks }) => sortable && indentTargets(tasks).has(task.id));
  const activeTimer = useWorkspaceValue(({ timeEntries }) => runningEntry(timeEntries, task.id));
  const canOutdent = sortable && task.parentId !== null;
  const completion = useCompletion(task);
  const { ticking, toggle } = useCompletionTick(task, completion);
  const selected = useContext(OpenTaskContext) === task.id;
  const keys = useTaskKeys(task, () => toggle());
  const swipe = useSwipe(
    (action) => (action === "complete" ? toggle() : keys.pick("date")),
    !drag?.dragging && !viewOnly
  );

  const nest = (inward: boolean) => {
    const { tasks } = workspace.getState();
    const target = inward ? indent(tasks, task.id) : outdent(tasks, task.id);
    if (target) run(() => workspace.moveTask(task.id, target));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    drag?.listeners?.onKeyDown?.(event);
    keys.onKeyDown(event);
    if (!sortable || event.defaultPrevented || event.altKey) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.key === "]" || event.key === "[") {
      event.preventDefault();
      nest(event.key === "]");
    }
  };

  const items: MenuItem[] = [];
  if (sortable && !viewOnly) {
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
  if (!viewOnly) {
    items.push(
      ...completeAllItems(completion.blocked, completion.completeAll),
      ...repeatItems(task, {
        forever: () => run(() => workspace.completeForever(task.id)),
        remove: () => run(() => workspace.setRecurrence(task.id, null)),
      }),
      { label: "Schedule", icon: LuCalendar, onSelect: () => keys.pick("date") }
    );
  }
  items.push(...timerItems(workspace, run, task.id, activeTimer));
  if (!viewOnly) {
    items.push({
      label: "Delete",
      icon: LuTrash2,
      danger: true,
      onSelect: () => deleteRecords({ kind: "task", id: task.id }),
    });
  }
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
        data-selected={selected || undefined}
        style={slide(indentStyle, swipe.offset, swipe.moving)}
        {...swipe.handlers}
      >
        {drag?.line && (
          <span
            aria-hidden
            className={`absolute inset-x-2 h-0.5 rounded bg-accent ${drag.line === "before" ? "-top-px" : "-bottom-px"}`}
          />
        )}
        {drag && !viewOnly && (
          <button
            ref={drag.handle}
            type="button"
            className="drag-handle absolute top-2.5 -left-[30px]"
            {...drag.attributes}
            aria-label={`Move ${task.title}`}
          >
            <LuGripVertical aria-hidden size={16} />
          </button>
        )}
        {subtasks > 0 && (
          <button
            type="button"
            className="absolute top-2 -left-[13px] inline-flex size-5 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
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
          task={task}
          checked={done}
          ticking={ticking}
          blocked={completion.blocked}
          hasSubtasks={completion.hasSubtasks}
          disabled={viewOnly}
          onToggle={toggle}
          className="mt-px"
        />
        <button
          type="button"
          data-open-task
          className="task-open"
          onClick={() => openTask(task.id)}
        >
          <span className="flex items-start gap-x-3">
            <span
              className={`min-w-0 flex-1 text-sm leading-5 break-words pointer-coarse:text-base ${titleTone(done, later, !!task.recurrence)}`}
            >
              {task.title}
            </span>
            {project && <ProjectMark project={project} />}
          </span>
          <TaskMeta task={task} parent={parent} />
        </button>
        <Menu
          label={`Options for ${task.title}`}
          items={items}
          className="-my-0.5 pointer-coarse:text-faint pointer-fine:absolute pointer-fine:top-1.5 pointer-fine:right-1 pointer-fine:bg-canvas pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:focus-visible:opacity-100 pointer-fine:aria-expanded:opacity-100"
        />
      </div>
      {keys.dialogs}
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
      className={`absolute inset-0 flex items-center gap-2 px-4 text-sm font-semibold ${className}`}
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

/** The due date (and time) as a short label, toned by urgency. */
function DueMark({ task }: { task: Task }) {
  const { today } = useUi();
  if (!task.due) return null;
  const done = task.completedAt !== null;
  return (
    <span className={`meta-mark ${done ? "" : TONE_CLASS[dueTone(task, today)]}`}>
      <LuCalendar aria-hidden size={12} />
      {dueLabel(task.due, today)}
    </span>
  );
}

/**
 * The line under a title: the due date, repeat, subtask progress, the next reminder, time spent,
 * attachments, the start date, labels, the parent, and what other apps or the sync say about the
 * task.
 */
export function TaskMeta({ task, parent }: Pick<TaskRowProps, "task" | "parent">) {
  const labels = useWorkspaceValue((state) => state.labels);
  const { today } = useUi();
  const source = useSource(task);
  const waiting = useWaiting(task);
  const files = useWorkspaceValue(({ attachments }) => attachmentCount(attachments, task.id));
  const steps = useWorkspaceValue(({ tasks }) => {
    const { done, total } = progress(tasks, task.id);
    return total ? `${done}/${total}` : "";
  });
  const chips = pickLabels(labels, task.labels);
  const later = startsLater(task, today);
  const timed = useSpentShown(task);
  const open = task.completedAt === null;
  const bell = open ? (task.reminders ?? []).length : 0;
  const parts = [
    task.due,
    steps,
    chips.length > 0,
    parent,
    later,
    timed,
    files > 0,
    bell > 0,
    source,
    waiting,
  ];
  if (!parts.some(Boolean)) return null;
  return (
    <span className="task-meta">
      <DueMark task={task} />
      {open && task.recurrence && (
        <span className="meta-mark">
          <LuRepeat aria-hidden size={12} className="shrink-0" />
          <span className="truncate">{describeRecurrence(task.recurrence, task.due)}</span>
        </span>
      )}
      {steps && (
        <span className="meta-mark">
          <LuCornerDownRight aria-hidden size={12} />
          <span className="sr-only">Subtasks done: </span>
          {steps}
        </span>
      )}
      {bell > 0 && (
        <span className="meta-mark">
          <LuBell aria-hidden size={12} />
          <span className="sr-only">Reminders: </span>
          {bell}
        </span>
      )}
      <FilesMark count={files} />
      {timed && <SpentMark task={task} />}
      {later && task.start && (
        <span className="meta-mark">
          <LuHourglass aria-hidden size={12} />
          Starts {shortDate(task.start.date, today)}
        </span>
      )}
      {chips.map((label) => (
        <span key={label.id} className="max-w-40 truncate">
          @{label.name}
        </span>
      ))}
      {parent && (
        <span className="meta-mark min-w-0">
          <LuCornerLeftUp aria-hidden size={12} className="shrink-0" />
          <span className="sr-only">Subtask of </span>
          <span className="max-w-40 truncate">{parent}</span>
        </span>
      )}
      {source && <SourceTag app={source} />}
      {waiting && (
        <span className="meta-mark text-warning">
          <LuCloudUpload aria-hidden size={12} />
          Not Yet Synced
        </span>
      )}
    </span>
  );
}

/** The project at the right of a row: its name and a square in its colour. */
function ProjectMark({ project }: { project: NonNullable<TaskRowProps["project"]> }) {
  return (
    <span className="flex max-w-36 shrink-0 items-center gap-1.5 text-xs leading-5 text-muted">
      <span className="truncate">{project.name}</span>
      {project.inbox ? (
        <LuInbox aria-hidden size={11} className="shrink-0" />
      ) : (
        <span
          aria-hidden
          className="color-square"
          style={{ background: colorHex(project.color) }}
        />
      )}
    </span>
  );
}

const countsByAttachment = new WeakMap<Attachment[], Map<string, number>>();

function attachmentCount(attachments: Attachment[], id: string): number {
  let counts = countsByAttachment.get(attachments);
  if (!counts) {
    counts = new Map();
    for (const { taskId } of attachments) counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
    countsByAttachment.set(attachments, counts);
  }
  return counts.get(id) ?? 0;
}

/** A paperclip with the number of attached files; nothing without any. */
function FilesMark({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span className="meta-mark">
      <LuPaperclip aria-hidden size={12} />
      <span className="sr-only">Attachments: </span>
      {count}
    </span>
  );
}
