import type { Filter } from "@taskies/wasm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { TaskList } from "@web/components/TaskList/TaskList";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterBar } from "@web/components/View/FilterBar";
import { setShowLater, useShowLater } from "@web/components/View/later";
import { NotFound } from "@web/components/View/NotFound";
import { TaskViews } from "@web/components/View/TaskViews";
import { LAYOUTS, useLayoutView } from "@web/components/View/useLayoutView";
import { useScope } from "@web/components/View/useScope";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { ViewSwitch } from "@web/components/View/ViewSwitch";
import { colorHex } from "@web/views/colors";
import { withLabel } from "@web/views/labels";
import { hideLater } from "@web/views/start";
import { useWorkspaceValue } from "@web/workspace/hooks";
import { useMemo } from "react";
import { useParams } from "react-router-dom";

const ALL: Filter[] = [{ kind: "all" }];

export default function LabelPage() {
  const { id = "" } = useParams();
  return <LabelView key={id} id={id} />;
}

/** The tasks with one label, across projects. */
function LabelView({ id }: { id: string }) {
  const labels = useWorkspaceValue((state) => state.labels);
  const tasks = useWorkspaceValue((state) => state.tasks);
  const { today } = useUi();
  const view = `label:${id}`;
  const settings = useViewOptions(view);
  const { options } = settings;
  const [layout, setLayout] = useLayoutView(view, settings);
  const [scope, setScope] = useScope(settings);
  const later = useShowLater(view);
  const label = labels.find((item) => item.id === id);
  const listed = useMemo(
    () => hideLater(withLabel(tasks, id, options.showCompleted), today, later),
    [tasks, id, options.showCompleted, today, later]
  );

  if (!label) {
    return <NotFound what="Label" />;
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
          <>
            <ViewSwitch views={LAYOUTS} value={layout} onChange={setLayout} />
            <ViewOptionsMenu
              settings={settings}
              later={{ show: later, onChange: (show) => setShowLater(view, show) }}
              view={view}
            />
          </>
        }
      />
      <FilterBar scope={scope} onChange={setScope} fields={["source", "project", "priority"]} />
      <TaskViews
        view={view}
        layout={layout}
        settings={settings}
        scope={scope}
        filters={ALL}
        tasks={listed}
        label={label.name}
        defaults={{ labels: [label.id] }}
        empty={empty}
      >
        {(rows) => (
          <>
            <TaskList
              label={label.name}
              tasks={rows}
              mixed
              layout={options.flat ? "flat" : "nested"}
              defaults={{ labels: [label.id] }}
            />
            {rows.length === 0 && empty}
          </>
        )}
      </TaskViews>
    </DensityContext.Provider>
  );
}
