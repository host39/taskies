import type { ComponentProps, ReactNode } from "react";
import { LuX } from "react-icons/lu";

export function TaskPanel({
  title,
  onClose,
  actions,
  footer,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  title: string;
  onClose: () => void;
  actions?: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div className={`task-panel ${className ?? ""}`} {...props}>
      <header className="task-panel-bar">
        <h2>{title}</h2>
        <div className="flex items-center gap-2">
          {actions}
          <button
            type="button"
            className="icon-button"
            aria-label={`Close ${title.toLowerCase()}`}
            onClick={onClose}
          >
            <LuX aria-hidden size={19} />
          </button>
        </div>
      </header>
      <div className="task-panel-body">{children}</div>
      <footer className="task-panel-footer">{footer}</footer>
    </div>
  );
}

export function DetailGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="task-panel-group" aria-label={title}>
      <h3>{title}</h3>
      <div className="task-panel-fields">{children}</div>
    </section>
  );
}
