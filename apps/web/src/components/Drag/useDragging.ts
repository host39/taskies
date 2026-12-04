import { useDndContext } from "@dnd-kit/core";
import type { DragData } from "@web/views/drag";

/** What is being dragged right now, if anything. */
export function useDragging(): DragData | undefined {
  return useDndContext().active?.data.current as DragData | undefined;
}
