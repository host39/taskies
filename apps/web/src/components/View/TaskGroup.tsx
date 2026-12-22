import { toggleCollapsed, useCollapsed } from "@web/components/Shell/collapsed";
import { GroupHeading } from "@web/components/View/GroupHeading";
import { type ReactNode, useId } from "react";

type TaskGroupProps = {
  /** A stable key, so the group stays collapsed ("today:overdue"). */
  name: string;
  title: string;
  aside?: string;
  count?: number;
  /** Buttons at the right of the heading. */
  actions?: ReactNode;
  children: ReactNode;
};

/** A titled group of tasks that collapses. */
export function TaskGroup({ name, title, aside, count, actions, children }: TaskGroupProps) {
  const key = `group:${name}`;
  const collapsed = useCollapsed().has(key);
  const id = useId();
  return (
    <section aria-labelledby={`${id}-heading`} className="mb-3">
      <GroupHeading
        id={`${id}-heading`}
        title={title}
        aside={aside}
        count={count}
        collapsed={collapsed}
        onToggle={() => toggleCollapsed(key)}
        controls={id}
      >
        {actions}
      </GroupHeading>
      <div id={id} hidden={collapsed}>
        {!collapsed && children}
      </div>
    </section>
  );
}
