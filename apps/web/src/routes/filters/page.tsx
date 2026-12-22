import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { FilterItem } from "@web/components/Filters/FilterItem";
import { AddLabel } from "@web/components/Labels/AddLabel";
import { LabelItem } from "@web/components/Labels/LabelItem";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { NavItem } from "@web/components/Sidebar/NavItem";
import { ViewHeader } from "@web/components/View/ViewHeader";
import path from "@web/routes/path";
import { dragId } from "@web/views/drag";
import { filterCounts, orderedFilters } from "@web/views/filters";
import { labelCounts } from "@web/views/labels";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type ReactNode, useMemo, useState } from "react";
import { LuCalendarOff, LuCircleCheckBig, LuListTodo, LuPlus, LuTimer } from "react-icons/lu";

/** Every saved filter and label, and the built-in views, with their counts. */
export default function FiltersPage() {
  const state = useWorkspaceState();
  const { filters, labels, tasks } = state;
  const { today, editFilter } = useUi();
  const [adding, setAdding] = useState(false);
  const sorted = useMemo(() => orderedFilters(filters), [filters]);
  const perFilter = useMemo(() => filterCounts(filters, state, today), [filters, state, today]);
  const perLabel = useMemo(() => labelCounts(tasks), [tasks]);

  return (
    <>
      <PageTitle page="Filters and Labels" />
      <ViewHeader title="Filters and Labels" />
      <div className="grid gap-8 md:grid-cols-2">
        <Group id="filters" title="Filters" add="Add Filter" onAdd={() => editFilter()}>
          <SortableContext
            id="page-filters"
            items={sorted.map((filter) => dragId("filter", filter.id))}
            strategy={verticalListSortingStrategy}
          >
            <ul className="space-y-0.5 pt-1">
              {sorted.map((filter) => (
                <FilterItem key={filter.id} filter={filter} count={perFilter.get(filter.id) ?? 0} />
              ))}
            </ul>
          </SortableContext>
          {sorted.length === 0 && <Empty>No filters yet.</Empty>}
        </Group>
        <Group id="labels" title="Labels" add="Add Label" onAdd={() => setAdding(true)}>
          <ul className="space-y-0.5 pt-1">
            {labels.map((label) => (
              <LabelItem key={label.id} label={label} count={perLabel.get(label.id) ?? 0} />
            ))}
          </ul>
          {adding && <AddLabel onDone={() => setAdding(false)} />}
          {!adding && labels.length === 0 && <Empty>No labels yet.</Empty>}
        </Group>
        <Group id="views" title="Views">
          <ul className="space-y-0.5 pt-1">
            <NavItem to={path.all} label="All Tasks" count={0}>
              <LuListTodo aria-hidden size={17} className="text-muted" />
            </NavItem>
            <NavItem to={path.noDate} label="No Due Date" count={0}>
              <LuCalendarOff aria-hidden size={17} className="text-muted" />
            </NavItem>
            <NavItem to={path.completed} label="Completed" count={0}>
              <LuCircleCheckBig aria-hidden size={17} className="text-muted" />
            </NavItem>
            <NavItem to={path.time} label="Time" count={0}>
              <LuTimer aria-hidden size={17} className="text-muted" />
            </NavItem>
          </ul>
        </Group>
      </div>
    </>
  );
}

function Group({
  id,
  title,
  add,
  onAdd,
  children,
}: {
  id: string;
  title: string;
  add?: string;
  onAdd?: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={`${id}-heading`}>
      <div className="flex min-h-10 items-center justify-between border-b border-line">
        <h2 id={`${id}-heading`} className="text-sm font-semibold">
          {title}
        </h2>
        {add && (
          <button type="button" className="header-button" onClick={onAdd}>
            <LuPlus aria-hidden size={14} />
            {add}
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="py-3 text-sm text-muted">{children}</p>;
}
