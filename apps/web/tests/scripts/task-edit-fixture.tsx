import { loadDomain } from "@taskies/wasm";
import { UiContext } from "@web/components/Shell/ui";
import { NotesField, TitleRow } from "@web/components/TaskSheet/fields";
import { TimeSection } from "@web/components/Time/TimeSection";
import { IndexedDbStore } from "@web/store/indexeddb";
import { useWorkspaceState, WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { createRoot } from "react-dom/client";

await loadDomain();
const store = await IndexedDbStore.open();
const workspace = await Workspace.open(store);
const otherTab = await IndexedDbStore.open();
await workspace.addTask({ title: "Original title", notes: "Original notes" });
const ignore = () => {};
let updates = 0;

function Fixture() {
  const { tasks, error } = useWorkspaceState();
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
      <button
        type="button"
        id="persist-remotely"
        onClick={async (event) => {
          const button = event.currentTarget;
          const other = await Workspace.open(otherTab);
          await other.updateTask(task.id, { notes: "Second tab notes" });
          button.dataset.saved = "true";
        }}
      >
        Save In Another Tab
      </button>
      <button
        type="button"
        id="read-store"
        onClick={async (event) => {
          const button = event.currentTarget;
          const { tasks } = await otherTab.load();
          button.dataset.notes = tasks[0].notes;
        }}
      >
        Read from Storage
      </button>
      <output id="saved">{JSON.stringify(task)}</output>
      <output id="error">{error}</output>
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
          try {
            await action();
            return true;
          } catch {
            return false;
          }
        },
      }}
    >
      <Fixture />
    </UiContext.Provider>
  </WorkspaceContext.Provider>
);
