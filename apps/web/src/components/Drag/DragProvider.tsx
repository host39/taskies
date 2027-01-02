import {
  type Announcements,
  type CollisionDetection,
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  type Modifier,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { getEventCoordinates } from "@dnd-kit/utilities";
import { ActiveTaskDrag } from "@web/components/Drag/TaskSort";
import { useUi } from "@web/components/Shell/ui";
import { accepts, type DragData, type Drop, dragId, drop } from "@web/views/drag";
import { filterInput } from "@web/views/filters";
import { useWorkspace } from "@web/workspace/hooks";
import { type ReactNode, useState } from "react";
import { LuGripVertical } from "react-icons/lu";

type Container = { data: { current?: unknown } };

function data(item: Container | null | undefined): DragData | undefined {
  return item?.data.current as DragData | undefined;
}

/**
 * Drop targets: a task over the sidebar or a calendar day takes the project or day under the
 * pointer; otherwise the nearest row, section header, or empty group of the kind the drag accepts.
 */
const collide: CollisionDetection = (args) => {
  const active = data(args.active);
  const usable = args.droppableContainers.filter((item) => accepts(active, data(item)));
  if (active?.type === "task") {
    const projects = usable.filter((item) => {
      const type = data(item)?.type;
      return type === "project" || type === "day";
    });
    const hit = pointerWithin({ ...args, droppableContainers: projects });
    if (hit.length) return hit;
    return closestCenter({
      ...args,
      droppableContainers: usable.filter((item) => {
        const type = data(item)?.type;
        return type !== "project" && type !== "day";
      }),
    });
  }
  return closestCenter({ ...args, droppableContainers: usable });
};

/** Arrow keys move between the targets the drag accepts (a task stays in its page's list). */
const keyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  const all = args.context.droppableContainers;
  const active = data(args.context.active);
  const scoped = {
    get: (id: Parameters<typeof all.get>[0]) => all.get(id),
    getEnabled: () =>
      all.getEnabled().filter((item) => {
        const target = data(item);
        return accepts(active, target) && !(active?.type === "task" && target?.type === "project");
      }),
  } as unknown as typeof all;
  return sortableKeyboardCoordinates(event, {
    ...args,
    context: { ...args.context, droppableContainers: scoped },
  });
};

function label(item: Container | null | undefined): string {
  return data(item)?.label ?? "the item";
}

const announcements: Announcements = {
  onDragStart: ({ active }) => `Picked up ${label(active)}.`,
  onDragOver: ({ active, over }) =>
    over
      ? `${label(active)} is over ${label(over)}.`
      : `${label(active)} is no longer over a place to drop it.`,
  onDragEnd: ({ active, over }) =>
    over ? `${label(active)} was dropped on ${label(over)}.` : `${label(active)} was dropped.`,
  onDragCancel: ({ active }) => `Moving ${label(active)} was cancelled.`,
};

const instructions =
  "To move an item, press Space or Enter on its handle, move it with the arrow keys, then press Space or Enter to drop it, or Escape to cancel.";

/**
 * Keeps the dragged card next to the pointer: the card is narrower than a row, so it starts just
 * right of where the row was grabbed, leaving the drop target under the pointer visible.
 * Keyboard drags keep it in place.
 */
const followPointer: Modifier = ({ activatorEvent, draggingNodeRect, transform }) => {
  const point = activatorEvent ? getEventCoordinates(activatorEvent) : null;
  if (!point || !draggingNodeRect) return transform;
  const offset = Math.max(0, point.x - draggingNodeRect.left + 12);
  return { ...transform, x: transform.x + offset };
};

type Sortable = { sortable?: { containerId: string; index: number } };

/** Whether the dragged item moved down past the target within the same list. */
function movedDown(event: DragEndEvent): boolean {
  const from = (event.active.data.current as Sortable | undefined)?.sortable;
  const to = (event.over?.data.current as Sortable | undefined)?.sortable;
  return !!from && !!to && from.containerId === to.containerId && from.index < to.index;
}

/**
 * Drag and drop for the whole app: tasks within and between lists and sections, onto sidebar
 * projects; sections and projects among their siblings. Mouse, touch (long press), and keyboard.
 */
export function DragProvider({ children }: { children: ReactNode }) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const [active, setActive] = useState<DragData | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: keyboardCoordinates })
  );

  const apply = (result: Drop) => {
    switch (result.kind) {
      case "due":
        return run(() => workspace.rescheduleTask(result.id, result.date));
      case "task":
        return run(() => workspace.moveTask(result.id, result.placement));
      case "section":
        return run(() => workspace.reorderSection(result.id, result.order));
      case "filter": {
        const filter = workspace.savedFilter(result.id);
        if (!filter) return;
        return run(() =>
          workspace.updateFilter(result.id, filterInput(filter, { order: result.order }))
        );
      }
      default:
        return run(() => workspace.updateProject(result.id, result.patch));
    }
  };

  const end = (event: DragEndEvent) => {
    setActive(null);
    const from = data(event.active);
    const to = data(event.over);
    if (!from || !to || event.active.id === event.over?.id) return;
    const result = drop(workspace.getState(), from, to, movedDown(event));
    if (result) apply(result);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collide}
      accessibility={{ announcements, screenReaderInstructions: { draggable: instructions } }}
      onDragStart={(event) => setActive(data(event.active) ?? null)}
      onDragEnd={end}
      onDragCancel={() => setActive(null)}
    >
      <ActiveTaskDrag.Provider value={active?.type === "task" ? dragId("task", active.id) : null}>
        {children}
      </ActiveTaskDrag.Provider>
      <DragOverlay dropAnimation={null} modifiers={[followPointer]}>
        {active && (
          <div className="drag-ghost">
            <LuGripVertical aria-hidden size={14} className="text-faint" />
            <span className="truncate">{active.label}</span>
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}
