import { type Account, loadDomain } from "@taskies/wasm";
import "@web/assets/styles/main.css";
import type { RecordChange } from "@web/assistant/preview";
import { ProposalText } from "@web/components/Assistant/ProposalText";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Invitations } from "@web/components/Sharing/Invitations";
import { UiContext } from "@web/components/Shell/ui";
import { MemoryStore } from "@web/store/memory";
import type { Sync, SyncState } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import type { ListInvitation } from "@web/sync/shares";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { createRoot } from "react-dom/client";

const PAGE = 20;
const ignore = () => undefined;

await loadDomain();
const workspace = await Workspace.open(new MemoryStore());

const account: Account = {
  id: "fixture",
  name: "Fixture",
  kind: "taskies",
  url: window.location.origin,
  username: "",
  order: 0,
  state: null,
  createdAt: 1,
  updatedAt: 1,
};
let state: SyncState = {
  accounts: [account],
  status: { [account.id]: { status: "synced", syncedAt: 1 } },
};
const listeners = new Set<() => void>();
const sync = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getState: () => state,
  secret: () => "fixture-session",
  encryption: () => ({ access: "server", unlocked: true, pending: false }),
} as unknown as Sync;

let invitations: ListInvitation[] = Array.from({ length: 45 }, (_, index) => ({
  id: `invitation-${index + 1}`,
  list: `list-${index + 1}`,
  name: `List ${index + 1}`,
  owner: "owner",
  ownerName: "Ada",
  role: "viewer",
}));
let held: Promise<void> | undefined;
const fixture = {
  waiting: false,
  release: ignore as () => void,
  /** Syncs, and holds the next answer with the invitations of this moment until `release`. */
  syncSlowly() {
    held = new Promise((resolve) => {
      fixture.release = resolve;
    });
    state = { ...state, status: { [account.id]: { status: "synced", syncedAt: 2 } } };
    for (const listener of listeners) listener();
  },
};

window.fetch = async (input, init) => {
  const { pathname, searchParams } = new URL(String(input));
  if (init?.method === "DELETE") {
    invitations = invitations.filter(({ id }) => !pathname.endsWith(`/${id}`));
    return new Response(null, { status: 204 });
  }
  const offset = Number(searchParams.get("offset"));
  const items = invitations.slice(offset, offset + PAGE);
  const answer = Response.json({ items, total: invitations.length });
  const wait = held;
  held = undefined;
  if (wait) {
    fixture.waiting = true;
    await wait;
    setTimeout(() => {
      fixture.waiting = false;
    }, 100);
  }
  return answer;
};
Object.assign(window, { fixture });

const records: RecordChange[] = Array.from({ length: 40 }, (_, index) => ({
  id: `task-${index + 1}`,
  kind: "tasks",
  action: "change",
  name: `Task ${index + 1}`,
  place: "Fixture · Home",
  fields: [{ name: "Priority", before: "Priority 4", after: "Priority 1" }],
}));

const root = document.getElementById("root");
if (!root) throw new Error("Missing long lists fixture root");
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
        {window.location.search === "?changes" ? (
          <ConfirmDialog
            open
            title="Apply This Change?"
            confirm="Apply"
            onConfirm={ignore}
            onCancel={ignore}
          >
            <ProposalText
              proposal={{ tool: "update_tasks", destinations: ["Fixture · Home"], records }}
            />
          </ConfirmDialog>
        ) : (
          <Invitations />
        )}
      </UiContext.Provider>
    </SyncContext.Provider>
  </WorkspaceContext.Provider>
);
