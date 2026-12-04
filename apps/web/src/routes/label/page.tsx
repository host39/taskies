import type { Filter } from "@taskies/wasm";
import { Board } from "@web/components/Board/Board";
import { useBoardTasks } from "@web/components/Board/useBoardTasks";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { TaskList } from "@web/components/TaskList/TaskList";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterLists } from "@web/components/View/FilterLists";
import { setShowLater, useShowLater } from "@web/components/View/later";
import { SortHint } from "@web/components/View/SortHint";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import path from "@web/routes/path";
import { isBoard } from "@web/views/board";
import { colorHex } from "@web/views/colors";
import { withLabel } from "@web/views/labels";
import { sortHint } from "@web/views/options";
import { hideLater } from "@web/views/start";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import { Link, useParams } from "react-router-dom";

const ALL: Filter[] = [{ kind: "all" }];

export default function LabelPage() {
  const { id = "" } = useParams();
  return <LabelView key={id} id={id} />;
}

/** The tasks with one label, across projects. */
function LabelView({ id }: { id: string }) {
  const { labels, tasks } = useWorkspaceState();
  const { today } = useUi();
  const view = `label:${id}`;
  const settings = useViewOptions(view);
  const { options } = settings;
  const later = useShowLater(view);
  const label = labels.find((item) => item.id === id);
  const hint = sortHint(options);
  const listed = useMemo(
    () => hideLater(withLabel(tasks, id, options.showCompleted), today, later),
    [tasks, id, options.showCompleted, today, later]
  );
  const board = isBoard(view, options);
  const cards = useBoardTasks(board ? ALL : null, options, listed);

  if (!label) {
    return (
      <>
        <PageTitle page="Label Not Found" />
        <EmptyState title="This label does not exist">It may have been deleted.</EmptyState>
        <p className="text-center">
          <Link to={path.inbox} className="text-sm font-semibold text-accent-text hover:underline">
            Go to Inbox
          </Link>
        </p>
      </>
    );
  }

  const empty = (
    <EmptyState title="No tasks with this label">
      Add a task here, or pick this label in a task's details.
    </EmptyState>
  );

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page={label.name} />
      <ViewHeader
        title={label.name}
        color={colorHex(label.color)}
        actions={
          <ViewOptionsMenu
            settings={settings}
            later={{ show: later, onChange: (show) => setShowLater(view, show) }}
            view={view}
          />
        }
      />
      {board ? (
        <Board view={view} settings={settings} tasks={cards} label={label.name} mixed />
      ) : hint ? (
        <>
          <SortHint text={hint} onManual={() => settings.change({ sort: [], group: "none" })} />
          <FilterLists
            filters={ALL}
            options={options}
            tasks={listed}
            list={view}
            label={label.name}
            empty={empty}
          />
        </>
      ) : (
        <>
          <TaskList
            label={label.name}
            tasks={listed}
            mixed
            layout={options.flat ? "flat" : "nested"}
            defaults={{ labels: [label.id] }}
          />
          {listed.length === 0 && empty}
        </>
      )}
    </DensityContext.Provider>
  );
}
