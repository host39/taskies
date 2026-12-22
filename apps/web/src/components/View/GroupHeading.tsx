import type { ReactNode } from "react";
import { LuChevronDown } from "react-icons/lu";

type GroupHeadingProps = {
  id: string;
  title: string;
  /** Muted text after the title ("Tomorrow"). */
  aside?: string;
  count?: number;
  /** What the count counts, for screen readers. */
  counted?: string;
  collapsed: boolean;
  onToggle: () => void;
  /** The id of the list the heading collapses. */
  controls: string;
  /** Buttons at the right. */
  children?: ReactNode;
};

/** The heading of a group of tasks: a chevron that collapses it, its name and its count. */
export function GroupHeading({
  id,
  title,
  aside,
  count,
  counted = "tasks",
  collapsed,
  onToggle,
  controls,
  children,
}: GroupHeadingProps) {
  return (
    <div className="group-heading">
      <button
        type="button"
        className="group-toggle"
        aria-expanded={!collapsed}
        aria-controls={controls}
        aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
        onClick={onToggle}
      >
        <LuChevronDown
          aria-hidden
          size={15}
          className={`transition-transform ${collapsed ? "-rotate-90" : ""}`}
        />
      </button>
      <h2 id={id} className="flex min-w-0 items-baseline gap-2">
        <span className="truncate">{title}</span>
        {aside && <span className="shrink-0 font-normal text-muted">{aside}</span>}
        {count !== undefined && (
          <span className="font-normal text-muted">
            <span className="sr-only">, {counted}: </span>
            {count}
          </span>
        )}
      </h2>
      {children && <div className="ml-auto flex shrink-0 items-center gap-1.5">{children}</div>}
    </div>
  );
}
