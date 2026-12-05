// The accounts section and the sidebar's account groups render with a sync engine.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { createKeyring } from "@taskies/wasm/crypto";
import { AppRouter } from "@web/routes";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { SyncError } from "@web/sync/types";
import { loadTestCrypto, loadTestDomain } from "@web/testing/domain";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

let workspace: Workspace;
let sync: Sync | null = null;
let locked: Sync | null = null;
let lockedSpace: Workspace;

beforeAll(async () => {
  await loadTestDomain();
  const store = new MemoryStore();
  workspace = await Workspace.open(store);
  await workspace.addProject("Garden");
  const offline = {
    run: async () => {
      throw new SyncError("The server cannot be reached.", "offline");
    },
  };
  sync = await Sync.open(workspace, store, { taskies: offline, caldav: offline });
  const account = await sync.addAccount(
    { kind: "taskies", name: "Work server", url: "https://tasks.example.com", order: 0 },
    "token"
  );
  await workspace.addProject({ name: "Reports", account: account.id });

  // A second device whose account turned encryption on elsewhere: locked here.
  await loadTestCrypto();
  const other = new MemoryStore();
  lockedSpace = await Workspace.open(other);
  const keyring = createKeyring("correct horse battery", 1).keyring;
  locked = await Sync.open(lockedSpace, other, {
    taskies: {
      run: async () => ({
        state: { cursor: 3, keyring, keyringSeq: 3 },
        remote: {},
        meta: [],
        done: [],
        warnings: [],
        locked: true,
      }),
    },
  });
  await locked.addAccount(
    { kind: "taskies", name: "Private server", url: "https://tasks.example.com", order: 0 },
    "token"
  );
});

function render(path: string, withSync = true, engine = sync, space = workspace): string {
  return renderToString(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={space}>
        <SyncContext.Provider value={withSync ? engine : null}>
          <AppRouter notices={{ memory: false, persistence: "persisted" }} />
        </SyncContext.Provider>
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
}

describe("accounts", () => {
  test("settings list accounts with their status and actions", () => {
    const html = render("/settings");
    expect(html).toContain('id="accounts"');
    expect(html).toContain("Work server");
    expect(html).toContain("Offline");
    expect(html).toContain("The server cannot be reached.");
    expect(html).toContain("Sync now");
    expect(html).toContain("Sign out");
    expect(html).toContain("Add Taskies server");
    expect(html).toContain("Add CalDAV account");
    expect(html).toContain("New projects go to");
    expect(html).toContain("Labels, filters and settings sync with");
  });

  test("the sidebar groups projects by account with a status dot", () => {
    const html = render("/inbox");
    expect(html).toContain("On this device");
    const local = html.indexOf("Garden");
    const heading = html.indexOf("Work server");
    const synced = html.indexOf("Reports");
    expect(local).toBeLessThan(heading);
    expect(heading).toBeLessThan(synced);
    expect(html).toContain('data-status="offline"');
    expect(html).toContain("Offline. Sync now");
  });

  test("each Taskies account has an encryption section", () => {
    const html = render("/settings");
    expect(html).toContain("End-to-end encryption");
    expect(html).toContain(">Turn on<");
    expect(html).not.toContain("Change passphrase");
  });

  test("a locked account offers to unlock and shows nothing secret", () => {
    const html = render("/settings", true, locked, lockedSpace);
    expect(html).toContain("Private server");
    expect(html).toContain("On, locked on this device");
    expect(html).toContain("Locked: enter your encryption passphrase.");
    expect(html).toContain("Unlock");
    expect(html).not.toContain(">Turn off<");
    expect(html).not.toContain(">Turn on<");
  });

  test("without a sync engine the section offers nothing to add", () => {
    const html = render("/settings", false);
    expect(html).toContain("No accounts yet");
    expect(html).not.toContain("Add CalDAV account");
  });
});
