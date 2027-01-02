import { loadDomain } from "@taskies/wasm";
import { Invitations } from "@web/components/Sharing/Invitations";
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
const store = new MemoryStore();
const workspace = await Workspace.open(store);
const local = await workspace.addProject("Holiday Plan");
const sync = await Sync.open(workspace, store, {});
const account = await sync.addAccount(
  { kind: "taskies", order: 0, url: window.location.origin, name: "Team Server" },
  "test-session"
);
const project = { ...local, account: account.id };
await workspace.applyRemote({ projects: { put: [project] } });
sync.getState().status[account.id] = { status: "synced", syncedAt: Date.now() };

const originalFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  const request = new URL(input instanceof Request ? input.url : input, window.location.origin);
  const usernames = ["ann_lee", "ann_l"];
  if (request.pathname === "/api/v1/invitations") {
    const items = usernames.map((username) => ({
      id: username,
      owner: username,
      ownerName: "Ann Lee",
      ownerUsername: username,
      name: "Shared List",
      list: username,
      role: "editor",
    }));
    return Promise.resolve(Response.json({ items, total: items.length }));
  }
  if (request.pathname.endsWith("/members")) {
    const items = usernames.map((username) => ({
      id: username,
      name: "Ann Lee",
      username,
      role: "editor",
      joined: true,
      you: false,
    }));
    return Promise.resolve(Response.json({ items, total: items.length }));
  }
  return originalFetch(input, init);
};

const ignore = () => undefined;
const root = document.getElementById("root");
if (!root) throw new Error("Missing sharing identities fixture root");
createRoot(root).render(
  <WorkspaceContext.Provider value={workspace}>
    <SyncContext.Provider value={sync}>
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
        <MemoryRouter>
          {window.location.search === "?members" ? (
            <ShareDialog
              open
              account={account}
              project={project}
              onClose={ignore}
              onLeft={ignore}
            />
          ) : (
            <Invitations />
          )}
        </MemoryRouter>
      </UiContext.Provider>
    </SyncContext.Provider>
  </WorkspaceContext.Provider>
);
