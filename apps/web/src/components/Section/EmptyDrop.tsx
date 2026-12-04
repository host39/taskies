import { useDroppable } from "@dnd-kit/core";
import { dragId } from "@web/views/drag";

type EmptyDropProps = {
  projectId: string;
  sectionId: string | null;
  /** Where the task would go, for screen readers ("Later", "No section"). */
  label: string;
};

/** A place to drop a task in a group that has no rows, shown while a task is dragged. */
export function EmptyDrop({ projectId, sectionId, label }: EmptyDropProps) {
  const { setNodeRef, isOver } = useDroppable({
    id: dragId("group", `${projectId}:${sectionId ?? ""}`),
    data: { type: "group", projectId, sectionId, label },
  });
  return (
    <div
      ref={setNodeRef}
      className={`my-1 flex h-10 items-center justify-center rounded-md border border-dashed text-xs ${isOver ? "border-accent bg-active text-accent-text" : "border-line text-faint"}`}
    >
      Drop here
    </div>
  );
}
