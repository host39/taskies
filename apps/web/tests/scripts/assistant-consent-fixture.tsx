import { loadDomain } from "@taskies/wasm";
import { DEVICE_INBOX, providerKey, setGrants } from "@web/assistant/access";
import { AssistantContext } from "@web/assistant/hooks";
import { Providers } from "@web/assistant/providers";
import { Chat } from "@web/components/Assistant/Chat";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { useWorkspaceState, WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

await loadDomain();
const store = new MemoryStore();
const workspace = await Workspace.open(store);
const id = "studio";
const url = "https://tasks.example";
const token = "session";
await workspace.applyRemote(
  {},
  {
    accounts: {
      put: [
        {
          id,
          kind: "taskies",
          name: "Studio",
          url,
          username: "",
          state: {},
          order: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    },
    secrets: { put: [{ id, secret: token }] },
  }
);
const sync = await Sync.open(workspace, store, {});
let sent = 0;
const requests = document.createElement("output");
requests.id = "assistant-requests";
requests.textContent = "0";
document.body.append(requests);

const providers = new Providers(async (_input, options) => {
  if (options?.method !== "POST") {
    return Response.json({ kind: "compatible", name: "Studio AI", model: "studio" });
  }
  sent += 1;
  requests.textContent = String(sent);
  const choice =
    sent === 1
      ? {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "test-change",
                function: {
                  name: "add_task",
                  arguments: JSON.stringify({ text: "Task after permission" }),
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        }
      : { delta: { content: "No changes made." }, finish_reason: "stop" };
  return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
});
await providers.refresh([{ id, url, token }]);
const account = sync.getState().accounts[0];
const provider = providers.selected();
if (!account || !provider) throw new Error("Missing assistant fixture account or provider");
setGrants(providerKey(account, provider), new Set([DEVICE_INBOX]));

function NumberOfTasks() {
  const { tasks } = useWorkspaceState();
  return <output id="saved-tasks">{tasks.length}</output>;
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing assistant consent fixture root");
createRoot(root).render(
  <MemoryRouter>
    <WorkspaceContext.Provider value={workspace}>
      <SyncContext.Provider value={sync}>
        <AssistantContext.Provider value={{ providers }}>
          <Chat />
          <NumberOfTasks />
        </AssistantContext.Provider>
      </SyncContext.Provider>
    </WorkspaceContext.Provider>
  </MemoryRouter>
);
