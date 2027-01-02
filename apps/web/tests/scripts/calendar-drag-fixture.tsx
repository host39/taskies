import { calendarDays, loadDomain } from "@taskies/wasm";
import "@web/assets/styles/main.css";
import { MonthView } from "@web/components/Calendar/MonthView";
import { WeekView } from "@web/components/Calendar/WeekView";
import { DragProvider } from "@web/components/Drag/DragProvider";
import { UiContext } from "@web/components/Shell/ui";
import { MemoryStore } from "@web/store/memory";
import { useWorkspaceState, WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { createRoot } from "react-dom/client";

await loadDomain();
const workspace = await Workspace.open(new MemoryStore());
await workspace.addTask({
  title: "Repeating task",
  due: { date: "2027-01-05", time: null },
  recurrence: { rule: "FREQ=DAILY", fromCompletion: false },
});

const today = "2027-01-04";
const view = new URLSearchParams(location.search).get("view");
const ignore = () => {};

function Fixture() {
  const { tasks } = useWorkspaceState();
  const days = calendarDays(tasks, today, "2027-01-10", today);
  const taskMap = new Map(tasks.map((task) => [task.id, task]));
  return (
    <DragProvider>
      {view === "month" ? (
        <MonthView
          days={days}
          tasks={taskMap}
          today={today}
          anchor={today}
          onAdd={ignore}
          onMore={ignore}
        />
      ) : (
        <WeekView days={days} tasks={taskMap} today={today} onAdd={ignore} />
      )}
      <output id="saved-due">{tasks[0]?.due?.date}</output>
    </DragProvider>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing calendar drag fixture root");
createRoot(root).render(
  <WorkspaceContext.Provider value={workspace}>
    <UiContext.Provider
      value={{
        today,
        openTask: ignore,
        quickAdd: ignore,
        editFilter: ignore,
        showHelp: ignore,
        openSearch: ignore,
        deleteRecords: ignore,
        notify: ignore,
        run: async (action) => {
          await action();
          return true;
        },
      }}
    >
      <Fixture />
    </UiContext.Provider>
  </WorkspaceContext.Provider>
);
