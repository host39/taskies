import { loadDomain } from "@taskies/wasm";
import { UiContext } from "@web/components/Shell/ui";
import { NotesField, TitleRow } from "@web/components/TaskSheet/fields";
import { TimeSection } from "@web/components/Time/TimeSection";
import { MemoryStore } from "@web/store/memory";
import { useWorkspaceState, WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { createRoot } from "react-dom/client";

await loadDomain();
const store = new MemoryStore();
const workspace = await Workspace.open(store);
const seeded = await workspace.addTask({ title: "Original title", notes: "Original notes" });
const ignore = () => {};
let updates = 0;

function Fixture() {
  const { tasks } = useWorkspaceState();
  const task = tasks[0];
  return (
    <>
      <TitleRow task={task} />
      <NotesField task={task} />
      <TimeSection task={task} />
      <button
        type="button"
        id="update"
        onClick={() => {
          updates += 1;
          return workspace.applyRemote({
            tasks: {
              put: [
                {
                  ...task,
                  title: "Updated title",
                  notes: updates === 1 ? "Updated notes" : "Later notes",
                  estimateMinutes: 45,
                  updatedAt: task.updatedAt + 1,
                },
              ],
            },
          });
        }}
      >
        Update From Sync
      </button>
      <output id="saved">{JSON.stringify(workspace.task(seeded.id))}</output>
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing task edit fixture root");
createRoot(root).render(
  <WorkspaceContext.Provider value={workspace}>
    <UiContext.Provider
      value={{
        today: "2027-01-02",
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
