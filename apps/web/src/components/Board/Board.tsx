import {
  type Announcements,
  closestCorners,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import {
  type BoardScope,
  boardColumns,
  boardPrefill,
  type Column,
  type Move,
  type Task,
} from "@taskies/wasm";
import { BoardColumn } from "@web/components/Board/BoardColumn";
import { ActiveTaskDrag, LARGE_TASK_LIST } from "@web/components/Drag/TaskSort";
import { AddSection } from "@web/components/Section/AddSection";
import { useUi } from "@web/components/Shell/ui";
import type { ViewSettings } from "@web/components/View/useViewOptions";
import { scrollBehavior } from "@web/motion";
import { boardOptions, dropMove, nextColumn, toDefaults, toggleKey } from "@web/views/board";
import { useWorkspace, useWorkspaceValue } from "@web/workspace/hooks";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { LuChevronLeft, LuChevronRight, LuGripVertical } from "react-icons/lu";

/** What a card or a column carries while dragging. */
export type CardData = { type: "card"; id: string; column: string; label: string };
export type ColumnData = { type: "column"; key: string; label: string };
type BoardData = CardData | ColumnData;

type Sortable = { sortable?: { containerId: string; index: number } };

type BoardProps = {
  /** The view id (`project:1`, `label:2`, `filter:3`, `inbox`). */
  view: string;
  settings: ViewSettings;
  /** The tasks the view selected, in its order. */
  tasks: Task[];
  /** The board's accessible name. */
  label: string;
  /** The project, on a project board (sections, and where new tasks go). */
  projectId?: string;
  /** Shows each card's project (views that mix projects). */
  mixed?: boolean;
};

function data(item: { data: { current?: unknown } } | null | undefined): BoardData | undefined {
  return item?.data.current as BoardData | undefined;
}

function name(item: { data: { current?: unknown } } | null | undefined): string {
  return data(item)?.label ?? "the card";
}

const announcements: Announcements = {
  onDragStart: ({ active }) => `Picked up ${name(active)}.`,
  onDragOver: ({ active, over }) =>
    over ? `${name(active)} is over ${name(over)}.` : `${name(active)} is not over a column.`,
  onDragEnd: ({ active, over }) =>
    over ? `${name(active)} was dropped on ${name(over)}.` : `${name(active)} was dropped.`,
  onDragCancel: ({ active }) => `Moving ${name(active)} was cancelled.`,
};

const instructions =
  "To move a card, press Space or Enter on its handle, move it with the arrow keys, then press Space or Enter to drop it, or Escape to cancel. Ctrl and the left or right arrow move a focused card to the next column.";

/**
 * A view as a board: one column per section, priority, label or due date, scrolling sideways.
 * Cards move between and within columns by drag and drop or the keyboard; the domain says what a
 * move changes. On a phone each column takes the screen width and a swipe snaps to the next one;
 * the switcher above jumps to a column and follows the swipes.
 */
export const Board = memo(function Board({
  view,
  settings,
  tasks,
  label,
  projectId,
  mixed = false,
}: BoardProps) {
  const workspace = useWorkspace();
  const all = useWorkspaceValue((state) => state.tasks);
  const projectSections = useWorkspaceValue((state) => state.sections);
  const labels = useWorkspaceValue((state) => state.labels);
  const { today, run } = useUi();
  const { options } = settings;
  const board = boardOptions(view, options);
  const by = board.columns;
  const manual = options.sort.length === 0;
  const [active, setActive] = useState<CardData | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const focus = useRef<{ id: string; column: string } | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const switcherId = useId();

  const sections = useMemo(
    () =>
      by === "section" && projectId
        ? projectSections.filter((section) => section.projectId === projectId)
        : [],
    [by, projectId, projectSections]
  );
  const scope = useMemo<BoardScope>(
    () => ({ today, sections, labels: by === "label" ? labels : [] }),
    [today, sections, by, labels]
  );
  const columns = useMemo(() => boardColumns(tasks, by, scope), [tasks, by, scope]);
  const byId = useMemo(() => new Map(all.map((task) => [task.id, task])), [all]);
  const order = JSON.stringify(columns.map(({ key }) => key));
  const columnOrder = useMemo(
    () => (JSON.parse(order) as string[]).map((key) => ({ key })),
    [order]
  );
  const current = columns.find((column) => column.key === shown) ?? columns[0];

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const move = useCallback(
    (step: Move) => run(() => workspace.moveCard(by, step, scope)),
    [run, workspace, by, scope]
  );

  /** Ctrl+Left / Ctrl+Right on a card: the next column, keeping focus on the card. */
  const shift = useCallback(
    (id: string, column: string, step: -1 | 1) => {
      const to = nextColumn(columnOrder, column, step);
      if (!to) return;
      focus.current = { id, column: to };
      setShown(to);
      move({ id, from: column, to });
    },
    [columnOrder, move]
  );

  // After a keyboard move, the card is in its new column: focus it there.
  useEffect(() => {
    const target = focus.current;
    if (!target || !columns.some((column) => column.key === target.column)) return;
    const card = document.querySelector<HTMLElement>(
      `[data-card="${CSS.escape(target.id)}"][data-column="${CSS.escape(target.column)}"] [data-grip]`
    );
    if (card) {
      focus.current = null;
      card.focus();
    }
  }, [columns]);

  const end = (event: DragEndEvent) => {
    setActive(null);
    const from = data(event.active);
    const over = data(event.over);
    if (from?.type !== "card" || !over) return;
    const start = (event.active.data.current as Sortable | undefined)?.sortable;
    const target = (event.over?.data.current as Sortable | undefined)?.sortable;
    const down =
      !!start && !!target && start.containerId === target.containerId && start.index < target.index;
    const step = dropMove(columns, from, over, down, manual, byId);
    if (step) move(step);
  };

  const collapse = (key: string) =>
    settings.change({ board: { ...board, collapsed: toggleKey(board.collapsed, key) } });

  const defaults = (column: Column) => {
    try {
      return toDefaults(boardPrefill(by, column.key, projectId, scope));
    } catch {
      return projectId ? { projectId } : {};
    }
  };

  /** Scrolls a column to the start of the strip (a phone shows one column at a time). */
  const jump = (key: string) => {
    setShown(key);
    strip.current
      ?.querySelector(`[data-column-key="${CSS.escape(key)}"]`)
      ?.scrollIntoView({ behavior: scrollBehavior(), block: "nearest", inline: "start" });
  };

  /** After a swipe, the switcher names the column at the start of the strip. */
  const follow = () => {
    const element = strip.current;
    if (!element) return;
    const start =
      element.getBoundingClientRect().left +
      Number.parseFloat(getComputedStyle(element).scrollPaddingLeft || "0");
    let closest: { key: string; distance: number } | null = null;
    for (const column of element.querySelectorAll<HTMLElement>("[data-column-key]")) {
      const distance = Math.abs(column.getBoundingClientRect().left - start);
      if (!closest || distance < closest.distance) {
        closest = { key: column.dataset.columnKey ?? "", distance };
      }
    }
    if (closest?.key) setShown(closest.key);
  };

  const step = (delta: -1 | 1) => {
    if (current) jump(nextColumn(columns, current.key, delta) ?? current.key);
  };

  return (
    <section className="board" aria-label={label}>
      {current && (
        <div className="flex items-center gap-2 pt-3 md:hidden">
          <button
            type="button"
            className="icon-button"
            aria-label="Previous column"
            disabled={columns[0]?.key === current.key}
            onClick={() => step(-1)}
          >
            <LuChevronLeft aria-hidden size={16} />
          </button>
          <label htmlFor={switcherId} className="sr-only">
            Column
          </label>
          <select
            id={switcherId}
            className="text-field flex-1 py-1"
            value={current.key}
            onChange={(event) => jump(event.target.value)}
          >
            {columns.map((column) => (
              <option key={column.key} value={column.key}>
                {`${column.title} (${column.count})`}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="icon-button"
            aria-label="Next column"
            disabled={columns.at(-1)?.key === current.key}
            onClick={() => step(1)}
          >
            <LuChevronRight aria-hidden size={16} />
          </button>
        </div>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCorners}
        accessibility={{ announcements, screenReaderInstructions: { draggable: instructions } }}
        onDragStart={(event) => {
          const item = data(event.active);
          setActive(item?.type === "card" ? item : null);
        }}
        onDragEnd={end}
        onDragCancel={() => setActive(null)}
      >
        <ActiveTaskDrag.Provider value={active ? `card:${active.column}:${active.id}` : null}>
          <div ref={strip} className="board-columns" onScroll={follow}>
            {columns.map((column, index) => (
              <BoardColumn
                key={column.key}
                column={column}
                tasks={byId}
                collapsed={board.collapsed.includes(column.key)}
                mixed={mixed}
                sortable={manual}
                windowed={tasks.length > LARGE_TASK_LIST}
                defaults={defaults(column)}
                section={sections.find((section) => section.id === column.key)}
                sections={sections}
                first={index === 0}
                last={index === columns.length - 1}
                onCollapse={() => collapse(column.key)}
                onShift={shift}
              />
            ))}
            {by === "section" && projectId && <AddColumn projectId={projectId} />}
          </div>
        </ActiveTaskDrag.Provider>
        <DragOverlay dropAnimation={null}>
          {active && (
            <div className="drag-ghost">
              <LuGripVertical aria-hidden size={14} className="text-faint" />
              <span className="truncate">{active.label}</span>
            </div>
          )}
        </DragOverlay>
      </DndContext>
    </section>
  );
});

/** "Add Section" after the last column of a project board. */
function AddColumn({ projectId }: { projectId: string }) {
  return (
    <div className="board-add">
      <AddSection projectId={projectId} />
    </div>
  );
}
