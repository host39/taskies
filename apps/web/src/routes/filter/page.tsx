import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterBar } from "@web/components/View/FilterBar";
import { NotFound } from "@web/components/View/NotFound";
import { TaskViews } from "@web/components/View/TaskViews";
import { LAYOUTS, useLayoutView } from "@web/components/View/useLayoutView";
import { useScope } from "@web/components/View/useScope";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { ViewSwitch } from "@web/components/View/ViewSwitch";
import { colorHex } from "@web/views/colors";
import { tryParse } from "@web/views/filters";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import { LuPencil } from "react-icons/lu";
import { useParams } from "react-router-dom";

export default function FilterPage() {
  const { id = "" } = useParams();
  return <FilterView key={id} id={id} />;
}

/** A saved filter: one list per comma-separated query, sorted and grouped by its options. */
function FilterView({ id }: { id: string }) {
  const workspace = useWorkspace();
  useWorkspaceState();
  const { editFilter } = useUi();
  const filter = workspace.savedFilter(id);
  const view = `filter:${id}`;
  const settings = useViewOptions(view, filter?.options);
  const { options } = settings;
  const [layout, setLayout] = useLayoutView(view, settings);
  const [scope, setScope] = useScope(settings);
  const filters = useMemo(() => (filter ? tryParse(filter.query) : null), [filter]);

  if (!filter) {
    return <NotFound what="Filter" />;
  }

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page={filter.name} />
      <ViewHeader
        title={filter.name}
        color={colorHex(filter.color)}
        subtitle={<code className="font-mono text-xs break-all">{filter.query}</code>}
        actions={
          <>
            <ViewSwitch views={LAYOUTS} value={layout} onChange={setLayout} />
            <button
              type="button"
              className="outline-button"
              onClick={() => editFilter({ id: filter.id })}
            >
              <LuPencil aria-hidden size={13} />
              Edit
            </button>
            <ViewOptionsMenu settings={settings} view={view} />
          </>
        }
      />
      <FilterBar scope={scope} onChange={setScope} />
      {filters ? (
        <TaskViews
          view={view}
          layout={layout}
          settings={settings}
          scope={scope}
          filters={filters}
          label={filter.name}
          headings={filters.length > 1}
          empty={
            <EmptyState title="No matching tasks">
              Tasks that match this filter show up here.
            </EmptyState>
          }
        />
      ) : (
        <EmptyState title="This query does not parse">Edit the filter to fix it.</EmptyState>
      )}
    </DensityContext.Provider>
  );
}
