import { beforeAll, expect, test } from "@rstest/core";
import { cleanDefaults, fieldLimits } from "@taskies/wasm";
import { loadTestDomain } from "@test/domain";
import { DefaultsForm } from "@web/components/Defaults/DefaultsForm";
import { FilterEditor } from "@web/components/Filters/FilterEditor";
import { AddLabel } from "@web/components/Labels/AddLabel";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { AddProject } from "@web/components/Sidebar/AddProject";
import { MemoryStore } from "@web/store/memory";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

beforeAll(loadTestDomain);

const ignore = () => undefined;
const ui: Ui = {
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
};

test("offers the domain limits for names and default notes", async () => {
  const workspace = await Workspace.open(new MemoryStore());
  const limits = fieldLimits();
  const name = "🧭".repeat(limits.title);
  const notes = "b".repeat(2001);
  const project = await workspace.addProject(name);
  expect(project.name).toBe(name);
  expect((await workspace.addSection(project.id, name)).name).toBe(name);
  expect((await workspace.addLabel(name)).name).toBe(name);
  expect((await workspace.addFilter({ name, query: "today" })).name).toBe(name);
  expect(cleanDefaults({ notes }).notes).toBe(notes);
  await expect(workspace.addProject(`${name}a`)).rejects.toThrow("characters");
  expect(() => cleanDefaults({ notes: "b".repeat(limits.taskNotes + 1) })).toThrow("characters");

  const markup = renderToStaticMarkup(
    <MemoryRouter>
      <WorkspaceContext.Provider value={workspace}>
        <UiContext.Provider value={ui}>
          <AddProject onDone={ignore} />
          <AddLabel onDone={ignore} />
          <FilterEditor draft={{ name, query: "today" }} onClose={ignore} />
          <DefaultsForm value={{ notes }} base={{}} fallback="app default" onChange={ignore} />
        </UiContext.Provider>
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
  expect(markup.match(/aria-label="Project name"[^>]*maxLength="(\d+)"/)?.[1]).toBe(
    String(name.length)
  );
  expect(markup.match(/aria-label="Label name"[^>]*maxLength="(\d+)"/)?.[1]).toBe(
    String(name.length)
  );
  expect(markup.match(/maxLength="(\d+)"[^>]*placeholder="Urgent work"/)?.[1]).toBe(
    String(name.length)
  );
  expect(
    markup.match(/placeholder="Text every new task starts with"[^>]*maxLength="(\d+)"/)?.[1]
  ).toBe(String(limits.taskNotes * 2));
});
