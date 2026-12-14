import type { ReactNode } from "react";

type ViewHeaderProps = {
  title: string;
  /** A line under the title ("Fri 4 Dec"). */
  subtitle?: ReactNode;
  /** A colour dot before the title (projects, labels and filters). */
  color?: string;
  /** Buttons at the right: the view options menu, and edit buttons. */
  actions?: ReactNode;
};

/** A page's heading with its actions. */
export function ViewHeader({ title, subtitle, color, actions }: ViewHeaderProps) {
  return (
    <header className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pt-6 md:items-end md:pt-8">
      <div className="min-w-0 max-w-full">
        <h1
          className={`flex items-center gap-2.5 text-[1.75rem] font-semibold tracking-tight md:text-2xl md:font-bold md:text-fg ${color ? "text-fg" : "text-accent-text"}`}
        >
          {color && (
            <span
              aria-hidden
              className="size-3 shrink-0 rounded-full"
              style={{ background: color }}
            />
          )}
          <span className="truncate">{title}</span>
        </h1>
        {subtitle && <div className="mt-0.5 text-sm text-muted">{subtitle}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </header>
  );
}
