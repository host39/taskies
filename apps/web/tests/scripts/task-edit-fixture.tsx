import { type Account, loadDomain } from "@taskies/wasm";
import type { VaultHeader } from "@taskies/wasm/crypto";
import { Slots } from "@web/components/Accounts/Encryption";
import { UiContext } from "@web/components/Shell/ui";
import { NotesField, TitleRow } from "@web/components/TaskSheet/fields";
import { TimeSection } from "@web/components/Time/TimeSection";
import { IndexedDbStore } from "@web/store/indexeddb";
import type { PreparedRecoveryKey, Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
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

const account: Account = {
  id: "fixture",
  name: "Fixture",
  kind: "taskies",
  url: "https://tasks.example.com",
  username: "",
  order: 0,
  state: null,
  createdAt: 1,
  updatedAt: 1,
};
const header: VaultHeader = {
  scheme: "rsauth/v1",
  kid: "fixture",
  verifier: "fixture",
  seal: "fixture",
  epoch: 1,
  slots: [],
};
let allowRecovery: (prepared: PreparedRecoveryKey) => void = () => undefined;
const recovery = new Promise<PreparedRecoveryKey>((resolve) => {
  allowRecovery = resolve;
});
const recoverySync = {
  passwordStale: () => false,
  prepareRecoveryKey: () => recovery,
  confirmRecoveryKey: async () => {},
} as unknown as Sync;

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
      <SyncContext.Provider value={recoverySync}>
        <Slots account={account} header={header} offered={false} />
        <button
          type="button"
          id="allow-recovery"
          onClick={() =>
            allowRecovery({
              account: account.id,
              previous: header,
              header,
              change: { epoch: 1, proof: "", seal: "", add: [], replace: [], remove: [] },
              recovery: "fixture-recovery-key",
            })
          }
        >
          Allow Recovery
        </button>
      </SyncContext.Provider>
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
