import type { Filter } from "@taskies/wasm";
import { Board } from "@web/components/Board/Board";
import { useBoardTasks } from "@web/components/Board/useBoardTasks";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { AddTask } from "@web/components/QuickAdd/AddTask";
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
import { isBoard } from "@web/views/board";
import { sortHint } from "@web/views/options";
import { inProject } from "@web/views/select";
import { hideLater } from "@web/views/start";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";

const VIEW = "inbox";
const ALL: Filter[] = [{ kind: "all" }];

export default function InboxPage() {
  const workspace = useWorkspace();
  const { tasks } = useWorkspaceState();
  const { today } = useUi();
  const settings = useViewOptions(VIEW);
  const { options } = settings;
  const later = useShowLater(VIEW);
  const inbox = workspace.inbox();
  const hint = sortHint(options);
  const listed = useMemo(
    () => hideLater(inProject(tasks, inbox.id, options.showCompleted), today, later),
    [tasks, inbox.id, options.showCompleted, today, later]
  );
  const board = isBoard(VIEW, options);
  const cards = useBoardTasks(board ? ALL : null, options, listed);
  const empty = (
    <EmptyState title="Your Inbox is clear">
      Capture anything on your mind with Add task, or press Q from anywhere.
    </EmptyState>
  );

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page="Inbox" />
      <ViewHeader
        title="Inbox"
        actions={
          <ViewOptionsMenu
            settings={settings}
            natural="Manual"
            later={{ show: later, onChange: (show) => setShowLater(VIEW, show) }}
            view={VIEW}
          />
        }
      />
      {board ? (
        <Board view={VIEW} settings={settings} tasks={cards} label="Inbox" projectId={inbox.id} />
      ) : hint ? (
        <>
          <SortHint text={hint} onManual={() => settings.change({ sort: [], group: "none" })} />
          <FilterLists
            filters={ALL}
            options={options}
            tasks={listed}
            list={VIEW}
            label="Inbox"
            mixed={false}
          />
          <AddTask defaults={{ projectId: inbox.id }} />
          {listed.length === 0 && empty}
        </>
      ) : (
        <>
          <TaskList
            label="Inbox"
            tasks={listed}
            layout={options.flat ? "flat" : "tree"}
            defaults={{ projectId: inbox.id }}
          />
          {listed.length === 0 && empty}
        </>
      )}
    </DensityContext.Provider>
  );
}
