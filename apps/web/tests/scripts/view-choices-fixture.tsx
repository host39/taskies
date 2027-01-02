import { loadDomain } from "@taskies/wasm";
import { UiContext } from "@web/components/Shell/ui";
import { SignupView } from "@web/routes/auth/signup";
import TimePage from "@web/routes/time/page";
import { MemoryStore } from "@web/store/memory";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";

await loadDomain();
const workspace = await Workspace.open(new MemoryStore());

const ignore = () => {};

function Approval() {
  const [updates, setUpdates] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setUpdates((value) => value + 1)}>
        Update Accounts
      </button>
      <SignupView
        state={{ step: "choose" }}
        choices={[{ id: "home", name: `Home ${updates}`, url: "https://home.example.com" }]}
        onLook={ignore}
        onDecide={ignore}
        onBack={ignore}
      />
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing view choices fixture root");

createRoot(root).render(
  <WorkspaceContext.Provider value={workspace}>
    <UiContext.Provider
      value={{
        today: "2027-01-03",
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
      <BrowserRouter>
        <Routes>
          <Route path="/time" element={<TimePage />} />
          <Route path="/auth/signup" element={<Approval />} />
        </Routes>
      </BrowserRouter>
    </UiContext.Provider>
  </WorkspaceContext.Provider>
);
