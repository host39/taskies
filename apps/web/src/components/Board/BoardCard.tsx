import type { Task } from "@taskies/wasm";
import { type TaskDrag, TaskSort } from "@web/components/Drag/TaskSort";
import { ErrorBoundary } from "@web/components/Error/ErrorBoundary";
import { Menu, type MenuItem } from "@web/components/Menu/Menu";
import { OpenTaskContext, useUi } from "@web/components/Shell/ui";
import { completeAllItems, useCompletion } from "@web/components/TaskRow/completion";
import { TaskCheck } from "@web/components/TaskRow/TaskCheck";
import { TaskMeta } from "@web/components/TaskRow/TaskRow";
import { useTaskKeys } from "@web/components/TaskRow/useTaskKeys";
import { timerItems } from "@web/components/Time/timerItems";
import { colorHex } from "@web/views/colors";
import { dueTone } from "@web/views/select";
import { useWorkspace, useWorkspaceValue } from "@web/workspace/hooks";
import { type KeyboardEvent, memo, useContext } from "react";
import { LuArrowLeft, LuArrowRight, LuGripVertical, LuTrash2 } from "react-icons/lu";

type BoardCardProps = {
  task: Task;
  /** The key of the column the card is in. */
  column: string;
  /** Shows the task's project. */
  mixed: boolean;
  /** The column keeps manual order (a sorted board only moves cards between columns). */
  sortable: boolean;
  windowed: boolean;
  /** The column is the board's first or last: no move further that way. */
  first: boolean;
  last: boolean;
  onShift: (id: string, column: string, step: -1 | 1) => void;
};

/**
 * A task on a board: checkbox, title (opens the details), and its due date, priority, labels and
 * subtask progress. Ctrl (Cmd on a Mac) with Left or Right moves it to the next column.
 */
export const BoardCard = memo(function BoardCard(props: BoardCardProps) {
  const { task, column, sortable, windowed } = props;
  return (
    <ErrorBoundary part="task">
      <TaskSort
        options={{
          id: `card:${column}:${task.id}`,
          data: { type: "card", id: task.id, column, label: task.title },
        }}
        windowed={windowed}
        animate={sortable}
      >
        {(drag) => <Card {...props} drag={drag} />}
      </TaskSort>
    </ErrorBoundary>
  );
});

const Card = memo(function Card({
  task,
  column,
  mixed,
  first,
  last,
  onShift,
  drag,
}: Omit<BoardCardProps, "sortable" | "windowed"> & { drag: TaskDrag }) {
  const workspace = useWorkspace();
  const { openTask, run, today, deleteRecords } = useUi();
  const selected = useContext(OpenTaskContext) === task.id;
  const completion = useCompletion(task);
  const done = task.completedAt !== null;
  const overdue = !done && dueTone(task, today) === "overdue";
  const project = useWorkspaceValue(({ projects }) =>
    mixed ? projects.find((item) => item.id === task.projectId) : undefined
  );

  const keys = useTaskKeys(task, () => void completion.toggle());
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    drag.listeners?.onKeyDown?.(event);
    keys.onKeyDown(event);
    if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey)) return;
    if (event.key === "ArrowLeft" && !first) {
      event.preventDefault();
      onShift(task.id, column, -1);
    } else if (event.key === "ArrowRight" && !last) {
      event.preventDefault();
      onShift(task.id, column, 1);
    }
  };

  const items: MenuItem[] = [
    {
      label: "Move Left",
      icon: LuArrowLeft,
      disabled: first,
      onSelect: () => onShift(task.id, column, -1),
    },
    {
      label: "Move Right",
      icon: LuArrowRight,
      disabled: last,
      onSelect: () => onShift(task.id, column, 1),
    },
    ...completeAllItems(completion.blocked, completion.completeAll),
    ...timerItems(workspace, run, task.id),
    {
      label: "Delete",
      icon: LuTrash2,
      danger: true,
      onSelect: () => deleteRecords({ kind: "task", id: task.id }),
    },
  ];

  return (
    <li
      ref={drag.ref}
      style={drag.style}
      data-card={task.id}
      data-column={column}
      data-overdue={overdue || undefined}
      data-selected={selected || undefined}
      className={`board-card group/row ${drag.dragging ? "opacity-40" : ""}`}
      {...drag.listeners}
      onKeyDown={onKeyDown}
      onFocus={drag.focus}
      onBlur={drag.blur}
      onPointerEnter={drag.pointerEnter}
    >
      <button
        ref={drag.handle}
        type="button"
        data-grip
        className="drag-handle absolute top-2 -left-0.5"
        {...drag.attributes}
        aria-label={`Move ${task.title}`}
      >
        <LuGripVertical aria-hidden size={14} />
      </button>
      <TaskCheck
        task={task}
        checked={done}
        blocked={completion.blocked}
        hasSubtasks={completion.hasSubtasks}
        onToggle={() => void completion.toggle()}
        className="mt-px"
      />
      <button type="button" data-open-task className="task-open" onClick={() => openTask(task.id)}>
        <span
          className={`block text-sm leading-5 break-words pointer-coarse:text-base ${done ? "text-muted line-through" : "text-fg"}`}
        >
          {task.title}
        </span>
        {drag.detailed && <TaskMeta task={task} />}
        {project && (
          <span className="mt-1 flex items-center gap-1.5 text-xs text-muted">
            <span
              aria-hidden
              className="color-square"
              style={{ background: colorHex(project.color) }}
            />
            <span className="truncate">{project.name}</span>
          </span>
        )}
      </button>
      <Menu
        label={`Options for ${task.title}`}
        items={items}
        className="-my-0.5 md:opacity-0 md:group-hover/row:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
      />
      {keys.dialogs}
    </li>
  );
});
