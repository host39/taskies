import { beforeAll, describe, expect, test } from "@rstest/core";
import { loadTestDomain } from "@test/domain";
import { searchAll } from "@web/components/Search/results";
import { initials } from "@web/components/Sidebar/SidebarFooter";
import { MemoryStore } from "@web/store/memory";
import { agoLabel } from "@web/views/dates";
import { Workspace } from "@web/workspace/workspace";

beforeAll(loadTestDomain);

describe("search", () => {
  test("finds tasks and places by name", async () => {
    const workspace = await Workspace.open(new MemoryStore());
    const project = await workspace.addProject("Garden");
    await workspace.addTask({ title: "Buy garden shears" });
    await workspace.addTask({ title: "Something else" });
    const found = searchAll(" garden ", workspace.getState(), "2026-12-04");
    expect(found.tasks.map((task) => task.title)).toEqual(["Buy garden shears"]);
    expect(found.places).toMatchObject([{ kind: "Project", id: project.id }]);
    expect(searchAll("  ", workspace.getState(), "2026-12-04").total).toBe(0);
  });
});

describe("the sidebar's foot", () => {
  test("takes the first and last word's letters", () => {
    expect(initials("John Q. Doe")).toBe("JD");
    expect(initials("taskies")).toBe("T");
    expect(initials("")).toBe("");
  });

  test("says how long ago the last sync was", () => {
    const now = 10 * 86_400_000;
    expect(agoLabel(now - 5_000, now)).toBe("Just Now");
    expect(agoLabel(now - 4 * 60_000, now)).toBe("4 Min Ago");
    expect(agoLabel(now - 3_600_000, now)).toBe("1 Hour Ago");
    expect(agoLabel(now - 3 * 86_400_000, now)).toBe("3 Days Ago");
  });
});
