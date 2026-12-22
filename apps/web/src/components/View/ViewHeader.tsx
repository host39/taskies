import type { ReactNode } from "react";

type ViewHeaderProps = {
  title: string;
  /** A small line above the title ("Wednesday 16 December"). */
  eyebrow?: string;
  /** Muted text beside the title ("8 Open", "December 2026"). */
  aside?: string;
  /** A line under the title (a filter's query). */
  subtitle?: ReactNode;
  /** A colour square before the title (projects, labels and filters). */
  color?: string;
  /** Buttons at the right: the view switch, the options menu, and the page's own. */
  actions?: ReactNode;
};

/** A page's heading with its actions. */
export function ViewHeader({ title, eyebrow, aside, subtitle, color, actions }: ViewHeaderProps) {
  return (
    <header className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2 pt-4 md:mb-4 md:pt-6">
      <div className="min-w-0 max-w-full">
        {eyebrow && <div className="mb-0.5 text-[0.8125rem] text-muted">{eyebrow}</div>}
        <div className="flex items-baseline gap-3">
          <h1 className="flex min-w-0 items-center gap-2.5 text-[1.625rem] leading-8 font-bold tracking-tight">
            {color && (
              <span
                aria-hidden
                className="size-3 shrink-0 rounded-[3px]"
                style={{ background: color }}
              />
            )}
            <span className="truncate">{title}</span>
          </h1>
          {aside && <span className="shrink-0 text-sm text-muted">{aside}</span>}
        </div>
        {subtitle && <div className="mt-0.5 text-sm text-muted">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
