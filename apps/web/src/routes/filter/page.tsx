import { Board } from "@web/components/Board/Board";
import { useBoardTasks } from "@web/components/Board/useBoardTasks";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterLists } from "@web/components/View/FilterLists";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import path from "@web/routes/path";
import { isBoard } from "@web/views/board";
import { colorHex } from "@web/views/colors";
import { tryParse } from "@web/views/filters";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import { LuPencil } from "react-icons/lu";
import { Link, useParams } from "react-router-dom";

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
  const filters = useMemo(() => (filter ? tryParse(filter.query) : null), [filter]);
  const board = isBoard(view, options);
  const cards = useBoardTasks(board ? filters : null, options);

  if (!filter) {
    return (
      <>
        <PageTitle page="Filter Not Found" />
        <EmptyState title="This filter does not exist">It may have been deleted.</EmptyState>
        <p className="text-center">
          <Link to={path.inbox} className="text-sm font-semibold text-accent-text hover:underline">
            Go to Inbox
          </Link>
        </p>
      </>
    );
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
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold text-muted transition-colors hover:bg-hover hover:text-fg"
              onClick={() => editFilter({ id: filter.id })}
            >
              <LuPencil aria-hidden size={13} />
              Edit
            </button>
            <ViewOptionsMenu settings={settings} view={view} />
          </>
        }
      />
      {filters && board ? (
        <Board view={view} settings={settings} tasks={cards} label={filter.name} mixed />
      ) : filters ? (
        <FilterLists
          filters={filters}
          options={options}
          list={view}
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
