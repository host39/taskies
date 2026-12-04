import { useDroppable } from "@dnd-kit/core";
import { useDragging } from "@web/components/Drag/useDragging";
import { type DragData, dragId } from "@web/views/drag";
import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";

type NavItemProps = {
  to: string;
  label: string;
  count: number;
  /** Makes the item a drop target for tasks (the Inbox). */
  drop?: DragData & { type: "project" };
  children: ReactNode;
};

/** A sidebar link; `NavLink` sets `aria-current="page"` on the active one. */
export function NavItem({ to, label, count, drop, children }: NavItemProps) {
  const dragging = useDragging();
  const { setNodeRef, isOver } = useDroppable({
    id: drop ? dragId("project", drop.id) : `nav:${to}`,
    data: drop,
    disabled: !drop,
  });
  const target = isOver && dragging?.type === "task";
  return (
    <li ref={setNodeRef}>
      <NavLink
        to={to}
        className={({ isActive }) =>
          `nav-item ${target ? "bg-active ring-2 ring-accent ring-inset" : isActive ? "bg-active font-semibold text-accent-text" : "text-fg"}`
        }
      >
        {children}
        <span className="flex-1 truncate">{label}</span>
        {count > 0 && (
          <span className="text-xs text-muted">
            <span className="sr-only">, open tasks: </span>
            {count}
          </span>
        )}
      </NavLink>
    </li>
  );
}
