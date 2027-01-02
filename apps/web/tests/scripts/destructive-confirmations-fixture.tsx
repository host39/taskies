import { loadDomain } from "@taskies/wasm";
import { AccountsSettings } from "@web/components/Accounts/AccountsSettings";
import { Encryption } from "@web/components/Accounts/Encryption";
import { ServerAccounts } from "@web/components/Accounts/ServerAccounts";
import { loadBackupModule } from "@web/components/Backup/backup";
import { ImportBackup } from "@web/components/Backup/ImportBackup";
import { ShareDialog } from "@web/components/Sharing/ShareDialog";
import { UiContext } from "@web/components/Shell/ui";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

await loadDomain();
const view = window.location.search.slice(1);
const store = new MemoryStore();
const workspace = await Workspace.open(store);
const localProject = await workspace.addProject("Trip Plan");
if (view === "backup") {
  await workspace.addTask({ title: "Check the route", projectId: localProject.id });
  await workspace.addLabel("travel");
}
const sync = await Sync.open(workspace, store, {});
const account = await sync.addAccount(
  { kind: "taskies", order: 0, url: window.location.origin, name: "Team Server" },
  "test-session"
);
const project = { ...localProject, account: account.id };
await workspace.applyRemote({ projects: { put: [project] } });
sync.runAccount = async () => undefined;

const state = sync.getState();
state.accounts = [
  {
    ...account,
    state: { shares: { [project.id]: { owner: "owner", role: "editor" } } },
  },
];
if (view === "reset") {
  state.status[account.id] = { status: "locked" };
  sync.vault = () => ({
    kid: "previous-key",
    scheme: "rsauth/v1",
    epoch: 1,
    seal: "",
    verifier: "",
    slots: [],
  });
}

const originalFetch = window.fetch.bind(window);
const admin = {
  id: "admin",
  username: "admin",
  displayName: "Admin",
  role: "administrator",
  disabled: false,
  pending: false,
};
window.fetch = (input, init) => {
  const request = new URL(input instanceof Request ? input.url : input, window.location.origin);
  const { pathname } = request;
  if (pathname === "/api/auth/me") return Promise.resolve(Response.json({ data: admin }));
  if (pathname === "/api/admin/users") {
    const target = {
      ...admin,
      id: "target",
      username: "target",
      role: "user",
      displayName: "Target",
    };
    return Promise.resolve(Response.json({ items: [target], total: 1 }));
  }
  if (pathname.endsWith("/members")) {
    return Promise.resolve(
      Response.json({
        items: [{ id: "admin", name: "Admin", role: "editor", joined: true, you: true }],
        total: 1,
      })
    );
  }
  if (pathname.endsWith("/members/admin/remove")) {
    document.body.dataset.leaveRequests = String(Number(document.body.dataset.leaveRequests) + 1);
    return Promise.resolve(Response.json({}));
  }
  return originalFetch(input, init);
};
document.body.dataset.leaveRequests = "0";

const openBackup = async () => {
  const input = document.querySelector<HTMLInputElement>("input[type=file]");
  if (!input) throw new Error("Missing file input");
  const backup = await loadBackupModule();
  const bytes = backup.exportBackup(
    { ...workspace.snapshot(), projects: [], tasks: [], labels: [] },
    {
      now: 1,
      app: "fixture",
    }
  );
  const file = new File([new Uint8Array(bytes)], "tasks.zip", { type: "application/zip" });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
};

const ignore = () => undefined;
const root = document.getElementById("root");
if (!root) throw new Error("Missing confirmation fixture root");
createRoot(root).render(
  <WorkspaceContext.Provider value={workspace}>
    <SyncContext.Provider value={sync}>
      <UiContext.Provider
        value={{
          today: "2026-12-10",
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
        <MemoryRouter initialEntries={[`/settings/accounts?account=${account.id}`]}>
          {view === "backup" && (
            <>
              <button type="button" onClick={openBackup}>
                Load Test Backup
              </button>
              <ImportBackup />
            </>
          )}
          {view === "admin" && <ServerAccounts account={account} />}
          {view === "reset" && <Encryption account={account} />}
          {view === "disconnect" && <AccountsSettings />}
          {view === "leave" && (
            <ShareDialog
              open
              account={account}
              project={project}
              onClose={ignore}
              onLeft={() => {
                document.body.dataset.left = "true";
              }}
            />
          )}
        </MemoryRouter>
      </UiContext.Provider>
    </SyncContext.Provider>
  </WorkspaceContext.Provider>
);
