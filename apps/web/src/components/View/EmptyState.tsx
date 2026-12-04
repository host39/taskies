type EmptyStateProps = {
  title: string;
  children?: string;
};

/** The friendly line a view shows when it has nothing to list. */
export function EmptyState({ title, children }: EmptyStateProps) {
  return (
    <div className="py-10 text-center">
      <p className="text-base font-semibold text-fg">{title}</p>
      {children && <p className="mt-1 text-sm text-muted">{children}</p>}
    </div>
  );
}
