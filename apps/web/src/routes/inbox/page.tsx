import type { Filter } from "@taskies/wasm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { TaskList } from "@web/components/TaskList/TaskList";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterBar } from "@web/components/View/FilterBar";
import { setShowLater, useShowLater } from "@web/components/View/later";
import { TaskViews } from "@web/components/View/TaskViews";
import { LAYOUTS, useLayoutView } from "@web/components/View/useLayoutView";
import { useScope } from "@web/components/View/useScope";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { ViewSwitch } from "@web/components/View/ViewSwitch";
import { inProject, openCount } from "@web/views/select";
import { hideLater } from "@web/views/start";
import { useWorkspace, useWorkspaceValue } from "@web/workspace/hooks";
import { useMemo } from "react";

const VIEW = "inbox";
const ALL: Filter[] = [{ kind: "all" }];

export default function InboxPage() {
  const workspace = useWorkspace();
  const tasks = useWorkspaceValue((state) => state.tasks);
  const { today } = useUi();
  const settings = useViewOptions(VIEW);
  const { options } = settings;
  const [layout, setLayout] = useLayoutView(VIEW, settings);
  const [scope, setScope] = useScope(settings);
  const later = useShowLater(VIEW);
  const inbox = workspace.inbox();
  const listed = useMemo(
    () => hideLater(inProject(tasks, inbox.id, options.showCompleted), today, later),
    [tasks, inbox.id, options.showCompleted, today, later]
  );
  const empty = (
    <EmptyState title="Your Inbox is clear">
      Anything you add without a project lands here.
    </EmptyState>
  );

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page="Inbox" />
      <ViewHeader
        title="Inbox"
        aside={openCount(tasks, inbox.id)}
        actions={
          <>
            <ViewSwitch views={LAYOUTS} value={layout} onChange={setLayout} />
            <ViewOptionsMenu
              settings={settings}
              natural="Manual"
              later={{ show: later, onChange: (show) => setShowLater(VIEW, show) }}
              view={VIEW}
            />
          </>
        }
      />
      <FilterBar scope={scope} onChange={setScope} fields={["label", "priority"]} />
      <TaskViews
        view={VIEW}
        layout={layout}
        settings={settings}
        scope={scope}
        filters={ALL}
        tasks={listed}
        label="Inbox"
        projectId={inbox.id}
        defaults={{ projectId: inbox.id }}
        empty={empty}
      >
        {(rows) => (
          <>
            <TaskList
              label="Inbox"
              tasks={rows}
              layout={options.flat ? "flat" : "tree"}
              defaults={{ projectId: inbox.id }}
            />
            {rows.length === 0 && empty}
          </>
        )}
      </TaskViews>
    </DensityContext.Provider>
  );
}
