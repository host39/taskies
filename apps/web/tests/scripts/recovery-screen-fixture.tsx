import { loadDomain } from "@taskies/wasm";
import { Encryption } from "@web/components/Accounts/Encryption";
import { UiContext } from "@web/components/Shell/ui";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { createRoot } from "react-dom/client";

await loadDomain();
const store = new MemoryStore();
const workspace = await Workspace.open(store);
const sync = await Sync.open(workspace, store, {});
const account = await sync.addAccount(
  { kind: "taskies", order: 0, url: window.location.origin, name: "Test Server" },
  "test-session"
);
sync.encryption = () => ({
  access: window.location.search === "?replace" ? "end_to_end" : "server",
  unlocked: true,
  pending: false,
});
sync.prepareKey = async () => ({
  recovery: "generated-fixture-recovery-key",
  replacement: { keys: { kid: "next", key: "" }, slots: [] },
  previous: { kid: "before", epoch: 1 },
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing recovery screen fixture root");
const app = createRoot(root);
const requests: { lease: string; enabled: boolean }[] = [];
let settleProtection: (allow: boolean) => void = () => undefined;
Object.defineProperty(navigator, "userAgent", { value: "Android" });
Object.assign(window, {
  isTauri: true,
  __TAURI_INTERNALS__: {
    invoke(command: string, args: (typeof requests)[number]) {
      if (command !== "plugin:credentials|recovery_screen") {
        return Promise.reject(new Error("Unexpected native command"));
      }
      requests.push(args);
      if (!args.enabled) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        settleProtection = (allow) => {
          if (allow) resolve();
          else reject(new Error("Window protection unavailable"));
        };
      });
    },
  },
  recoveryFixture: {
    requests,
    settle: (allow: boolean) => settleProtection(allow),
    unmount: () => app.unmount(),
  },
});
const ignore = () => undefined;
app.render(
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
        <Encryption account={account} />
      </UiContext.Provider>
    </SyncContext.Provider>
  </WorkspaceContext.Provider>
);
