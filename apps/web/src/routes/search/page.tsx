import { type Filter, searchTasks } from "@taskies/wasm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { SearchBox } from "@web/components/Search/SearchBox";
import { useUi } from "@web/components/Shell/ui";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterLists } from "@web/components/View/FilterLists";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { searchPath } from "@web/routes/path";
import { runOptions } from "@web/views/filters";
import { clearRecent, loadRecent } from "@web/views/searches";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";
import { LuHistory, LuSave } from "react-icons/lu";
import { Link, useSearchParams } from "react-router-dom";

const VIEW = "search";
const ALL: Filter[] = [{ kind: "all" }];

/** Search results for `?q=`, with "Save as filter"; recent searches while the box is empty. */
export default function SearchPage() {
  const [params] = useSearchParams();
  const query = (params.get("q") ?? "").trim();
  const state = useWorkspaceState();
  const { today, editFilter } = useUi();
  const settings = useViewOptions(VIEW);
  const { options } = settings;
  const [recent, setRecent] = useState(loadRecent);

  // Open matches come from the search box's own matching; with "show completed" the same words
  // run as a `search:` query, which can include completed tasks.
  const found = useMemo(() => {
    if (!query || options.showCompleted) return undefined;
    const ids = new Set(searchTasks(query, state, runOptions(today)));
    return state.tasks.filter((task) => ids.has(task.id));
  }, [query, options.showCompleted, state, today]);
  const filters = useMemo<Filter[]>(
    () => (found ? ALL : [{ kind: "search", text: query }]),
    [found, query]
  );

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page="Search" />
      <ViewHeader
        title="Search"
        subtitle={query ? `Results for "${query}"` : undefined}
        actions={
          query ? (
            <>
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold text-muted transition-colors hover:bg-hover hover:text-fg"
                onClick={() => editFilter({ name: query, query: `search: ${query}` })}
              >
                <LuSave aria-hidden size={13} />
                Save as filter
              </button>
              <ViewOptionsMenu settings={settings} />
            </>
          ) : undefined
        }
      />
      <div className="mb-4 md:hidden">
        <SearchBox large />
      </div>
      {query ? (
        <FilterLists
          filters={filters}
          options={options}
          tasks={found}
          list={VIEW}
          label="Search results"
          empty={
            <EmptyState title="No tasks found">
              Search looks at task names, notes and labels.
            </EmptyState>
          }
        />
      ) : recent.length ? (
        <section aria-labelledby="recent-heading">
          <h2 id="recent-heading" className="section-heading justify-between">
            Recent searches
            <button
              type="button"
              className="text-xs font-semibold text-muted hover:text-fg"
              onClick={() => {
                clearRecent();
                setRecent([]);
              }}
            >
              Clear
            </button>
          </h2>
          <ul>
            {recent.map((item) => (
              <li key={item}>
                <Link
                  to={searchPath(item)}
                  className="flex items-center gap-3 border-b border-line py-2 text-sm text-fg hover:text-accent-text"
                >
                  <LuHistory aria-hidden size={15} className="text-muted" />
                  {item}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <EmptyState title="Search your tasks">
          Find tasks by name, notes, project or label.
        </EmptyState>
      )}
    </DensityContext.Provider>
  );
}
