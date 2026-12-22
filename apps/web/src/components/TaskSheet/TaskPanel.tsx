import type { ComponentProps, ReactNode } from "react";
import { LuX } from "react-icons/lu";

/** The frame of an open task: a bar with its place, menu and close button, and its fields. */
export function TaskPanel({
  place,
  onClose,
  actions,
  footer,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  /** Where the task is: its project and section, or its parent. */
  place: ReactNode;
  onClose: () => void;
  actions?: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div className={`task-panel ${className ?? ""}`} {...props}>
      <header className="task-panel-bar">
        <div className="min-w-0 flex-1 text-xs text-muted">{place}</div>
        {actions}
        <button
          type="button"
          className="square-button"
          aria-label="Close Task Details"
          onClick={onClose}
        >
          <LuX aria-hidden size={16} />
        </button>
      </header>
      <div className="task-panel-body">{children}</div>
      <footer className="task-panel-footer">{footer}</footer>
    </div>
  );
}
