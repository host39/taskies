import { LuCircleCheck } from "react-icons/lu";

type ViewHeaderProps = {
  title: string;
  /** A line under the title ("Fri 4 Dec"). */
  subtitle?: string;
  /** A colour dot before the title (projects and labels). */
  color?: string;
  completed: boolean;
  onToggleCompleted: () => void;
};

/** A page's heading with its "Show completed" toggle. */
export function ViewHeader({
  title,
  subtitle,
  color,
  completed,
  onToggleCompleted,
}: ViewHeaderProps) {
  return (
    <header className="mb-4 flex items-end justify-between gap-4 pt-2 md:pt-8">
      <div className="min-w-0">
        <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-fg">
          {color && (
            <span
              aria-hidden
              className="size-3 shrink-0 rounded-full"
              style={{ background: color }}
            />
          )}
          <span className="truncate">{title}</span>
        </h1>
        {subtitle && <p className="mt-0.5 text-sm text-muted">{subtitle}</p>}
      </div>
      <button
        type="button"
        aria-pressed={completed}
        onClick={onToggleCompleted}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold transition-colors hover:bg-hover ${completed ? "text-accent-text" : "text-muted"}`}
      >
        <LuCircleCheck aria-hidden size={14} />
        {completed ? "Hide completed" : "Show completed"}
      </button>
    </header>
  );
}
