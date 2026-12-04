import { type Filter, printFilter, type Task, type ViewOptions } from "@taskies/wasm";
import { GroupedList } from "@web/components/View/GroupedList";
import { useLists } from "@web/components/View/useLists";
import type { ReactNode } from "react";

type FilterListsProps = {
  filters: Filter[];
  options: ViewOptions;
  /** Runs over these tasks only (a project's or a label's); every task when absent. */
  tasks?: Task[];
  /** A stable key for collapsed groups ("filter:1"). */
  list: string;
  /** The accessible name of a list. */
  label: string;
  /** Shows each query above its list (saved filters with several queries). */
  headings?: boolean;
  /** Shows each task's project. */
  mixed?: boolean;
  /** What shows when no list has a task. */
  empty?: ReactNode;
};

/** The lists of a query, one per comma-separated part, sorted and grouped by the view's options. */
export function FilterLists({
  filters,
  options,
  tasks,
  list,
  label,
  headings = false,
  mixed = true,
  empty,
}: FilterListsProps) {
  const lists = useLists(filters, options, tasks);
  if (lists.every((groups) => groups.length === 0) && !headings) return <>{empty}</>;
  return (
    <div className="space-y-6">
      {lists.map((groups, index) => {
        const query = filters[index];
        const heading = headings && query ? printFilter([query]) : null;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: one list per query, in query order
          <section key={index} aria-label={heading ?? label}>
            {heading && (
              <h2 className="mb-1 truncate font-mono text-xs font-semibold text-muted">
                {heading}
              </h2>
            )}
            {groups.length ? (
              <GroupedList
                groups={groups}
                list={`${list}:${index}`}
                label={heading ?? label}
                flat={options.flat}
                mixed={mixed}
              />
            ) : (
              <p className="border-b border-line py-2 text-sm text-faint">No tasks</p>
            )}
          </section>
        );
      })}
    </div>
  );
}
