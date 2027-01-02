import { beforeAll, describe, expect, test } from "@rstest/core";
import type { Account, Project, Task } from "@taskies/wasm";
import { listGroup } from "@taskies/wasm/crypto";
import { loadTestCrypto } from "@test/domain";
import { testVault, USER } from "@test/vault";
import type { Change, Snapshot } from "@web/store/types";
import { type ListRole, listGroupId, projectRole, refusals, without } from "@web/sync/shares";

const VIEW = "You can only view this list.";
const OWNER = "Only the owner can change a shared list.";

beforeAll(loadTestCrypto);

const account = {
  id: "work",
  kind: "taskies",
  url: "https://taskies.example.test",
  state: {
    shares: {
      edit: { role: "editor", owner: "u2", group: "theirs" },
      mine: { role: "owner", owner: "u1", people: [], group: "claimed" },
      view: { role: "viewer", owner: "u2" },
    },
    joined: { edit: "theirs" },
  },
} as unknown as Account;
const project = (id: string, parentId: string | null = null) =>
  ({ id, parentId, account: "work" }) as Project;
const task = (id: string, projectId: string) => ({ id, projectId }) as Task;

const before = {
  projects: ["edit", "mine", "view", "private"].map((id) => project(id)),
  sections: [],
  tasks: [task("e", "edit"), task("m", "mine"), task("v", "view"), task("p", "private")],
} as unknown as Snapshot;

const refused = (change: Change) =>
  refusals([account], before, change).map(({ id, message }) => [id, message]);

describe("shared lists on the device", () => {
  test("the group of an own list comes from its owner and list IDs", async () => {
    const { state, url, id } = account;
    const { sharing } = testVault();
    const confirmed = {
      ...account,
      state: {
        ...(state as object),
        sharing: { ...sharing, snapshot: { account: id, url, user: USER, sharing } },
      },
    };
    await expect(
      Promise.all(["edit", "mine", "view"].map((list) => listGroupId(confirmed, list)))
    ).resolves.toEqual(["theirs", listGroup(USER, "mine"), undefined]);
    const unread = {
      ...account,
      state: {
        shares: {
          mine: { role: "owner", owner: "u1", group: "claimed" },
          edit: { role: "editor", owner: "u2", group: "swapped" },
        },
        joined: { edit: "theirs" },
      },
    };
    await expect(listGroupId(unread, "mine")).resolves.toBeUndefined();
    await expect(listGroupId(unread, "edit")).resolves.toBe("theirs");
  });

  test("a role comes from the list's own account", () => {
    const roles = before.projects.map((item) => projectRole([account], item));
    expect(roles).toEqual(["editor", "owner", "viewer", undefined] satisfies (
      | ListRole
      | undefined
    )[]);
    expect(projectRole([{ ...account, id: "other" }], before.projects[0])).toBeUndefined();
  });

  test("a viewer changes no task, also not by moving it", () => {
    const put = [task("e", "edit"), task("m", "mine"), task("v", "private"), task("p", "view")];
    expect(refused({ tasks: { put } })).toEqual([
      ["v", VIEW],
      ["p", VIEW],
    ]);
    expect(refused({ tasks: { delete: ["e", "v"] } })).toEqual([["v", VIEW]]);
  });

  test("only the owner changes the list itself or puts lists in it", () => {
    const put = [project("edit"), project("mine"), project("new", "view")];
    expect(refused({ projects: { put, delete: ["view", "private"] } })).toEqual([
      ["edit", OWNER],
      ["new", OWNER],
      ["view", OWNER],
    ]);
  });

  test("the rest of a change stays", () => {
    const change: Change = { tasks: { put: [task("e", "edit"), task("v", "view")] } };
    const kept = without(change, refusals([account], before, change));
    expect(kept.tasks?.put).toEqual([task("e", "edit")]);
  });
});
