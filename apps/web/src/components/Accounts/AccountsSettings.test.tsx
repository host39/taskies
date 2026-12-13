// The accounts section and the sidebar's account groups render with a sync engine.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { createProject } from "@taskies/wasm";
import { createVault } from "@taskies/wasm/crypto";
import { Slots, UnlockDialog } from "@web/components/Accounts/Encryption";
import { RenameDialog } from "@web/components/Accounts/RenameDialog";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { AppRouter } from "@web/routes";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { type RunInput, SyncError } from "@web/sync/types";
import { keySupport } from "@web/sync/webauthn";
import { FakeKey, fakeApp, fakeBrowser } from "@web/testing/authenticator";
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
  const vault = createVault("correct horse battery", 1).vault;
  locked = await Sync.open(lockedSpace, other, {
    taskies: {
      run: async () => ({
        state: { cursor: 3, vault: vault.kid, vaultEpoch: 1 },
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
    const html = render("/settings/accounts");
    expect(html).toContain(">Accounts and sync</h1>");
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
    const html = render("/settings/accounts");
    expect(html).toContain("End-to-end encryption");
    expect(html).toContain(">Turn on<");
    expect(html).not.toContain("Change passphrase");
  });

  test("a locked account offers to unlock and shows nothing secret", () => {
    const html = render("/settings/accounts", true, locked, lockedSpace);
    expect(html).toContain("Private server");
    expect(html).toContain("On, locked on this device");
    expect(html).toContain("Locked: enter your encryption passphrase.");
    expect(html).toContain("Unlock");
    expect(html).not.toContain(">Turn off<");
    expect(html).not.toContain(">Turn on<");
  });

  test("an unlocked account lists its key vault's slots", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    // The data key this device cached after unlocking (`e2ee:` plus the account id).
    const key = JSON.stringify({ kid: "k1", key: "secret" });
    await space.applyRemote({}, { secrets: { put: [{ id: "e2ee:acc-1", secret: key }] } });
    const passphrase = {
      id: "s1",
      kind: "passphrase" as const,
      scheme: "rsauth/v1",
      label: "Passphrase",
      wrap: "w",
      lastUsedAt: "2026-12-01T10:00:00Z",
    };
    const recovery = { ...passphrase, id: "s2", kind: "recovery_key" as const, label: "Spare" };
    let slots = [passphrase, recovery];
    const engine = await Sync.open(
      space,
      store,
      {
        taskies: {
          run: async () => ({
            state: { cursor: 1, vault: "k1", vaultEpoch: 2 },
            remote: {},
            meta: [],
            done: [],
            warnings: [],
            vault: { scheme: "rsauth/v1", kid: "k1", epoch: 2, verifier: "v", seal: "s", slots },
          }),
        },
      },
      { id: () => "acc-1" }
    );
    await engine.addAccount(
      { kind: "taskies", name: "Vault server", url: "https://tasks.example.com", order: 0 },
      "token"
    );
    let html = render("/settings/accounts", true, engine, space);
    expect(html).toContain("Change passphrase");
    expect(html).toContain("Spare");
    expect(html).toContain("Last used");
    expect(html).toContain("Make a new recovery key");
    expect(html).toContain('aria-label="Remove Spare"');
    expect(html).not.toContain("Only one way to unlock");

    slots = [passphrase];
    await engine.run("acc-1");
    html = render("/settings/accounts", true, engine, space);
    expect(html).toContain("Only one way to unlock");
    expect(html).not.toContain("Spare");
    expect(html).not.toContain('aria-label="Remove Passphrase"');
  });

  test("security keys are listed, added, and offered at unlock where the browser can", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    const key = JSON.stringify({ kid: "k1", key: "secret" });
    await space.applyRemote({}, { secrets: { put: [{ id: "e2ee:acc-2", secret: key }] } });
    const passphrase = {
      id: "s1",
      kind: "passphrase" as const,
      scheme: "rsauth/v1",
      label: "Passphrase",
      wrap: "w",
      lastUsedAt: null,
    };
    const blue = {
      ...passphrase,
      id: "s3",
      kind: "security_key" as const,
      label: "Blue key",
      credentialId: "Y3JlZA",
      prfSalt: "c2FsdA",
      rpId: "tasks.example.com",
    };
    const engine = await Sync.open(
      space,
      store,
      {
        taskies: {
          run: async () => ({
            state: { cursor: 1, vault: "k1", vaultEpoch: 2 },
            remote: {},
            meta: [],
            done: [],
            warnings: [],
            vault: {
              scheme: "rsauth/v1",
              kid: "k1",
              epoch: 2,
              verifier: "v",
              seal: "s",
              slots: [passphrase, blue],
            },
          }),
        },
      },
      { id: () => "acc-2" }
    );
    const account = await engine.addAccount(
      { kind: "taskies", name: "Key server", url: "https://tasks.example.com", order: 0 },
      "token"
    );
    const unlock = () =>
      renderToString(
        <SyncContext.Provider value={engine}>
          <UnlockDialog open account={account} onClose={() => undefined} />
        </SyncContext.Provider>
      );

    // Without WebAuthn: listed and removable, but nothing to add or touch.
    await keySupport();
    let html = render("/settings/accounts", true, engine, space);
    expect(html).toContain("Blue key");
    expect(html).toMatch(/Security key( for tasks\.example\.com)? · Never used/);
    expect(html).toContain('aria-label="Remove Blue key"');
    // Any slot can go while another remains, the passphrase too.
    expect(html).toContain('aria-label="Remove Passphrase"');
    expect(html).not.toContain(">Add security key<");
    expect(unlock()).not.toContain("Use security key");

    let browser = fakeBrowser(new FakeKey("blue"));
    try {
      await keySupport();
      html = render("/settings/accounts", true, engine, space);
      expect(html).toContain(">Add security key<");
      expect(html).toContain("Security key · Never used");
      expect(unlock()).toContain("Use security key");
      // A slot bound to another relying party is not offered here.
      browser.restore();
      browser = fakeBrowser(new FakeKey("blue"), { hostname: "other.example.com" });
      await keySupport();
      expect(unlock()).not.toContain("Use security key");
      html = render("/settings/accounts", true, engine, space);
      expect(html).toContain("Security key for tasks.example.com · Never used");
    } finally {
      browser.restore();
      await keySupport();
    }

    // The Android app reaches keys through Credential Manager, for the server's hostname.
    let app = fakeApp("android");
    try {
      await keySupport();
      html = render("/settings/accounts", true, engine, space);
      expect(html).toContain(">Add security key<");
      expect(html).toContain("Security key · Never used");
      expect(unlock()).toContain("Use security key");
    } finally {
      app.restore();
    }

    // Android below 9 has the Credential Manager path but no passkeys: say why, too.
    app = fakeApp("android");
    app.unavailable = true;
    try {
      await keySupport();
      html = render("/settings/accounts", true, engine, space);
      expect(html).not.toContain(">Add security key<");
      expect(html).toContain("use security keys or passkeys yet");
      expect(unlock()).not.toContain("Use security key");
      expect(unlock()).toContain("use security keys or passkeys yet");
    } finally {
      app.restore();
      await keySupport();
    }

    // The other apps say why there are no keys instead of offering a button that fails.
    for (const platform of ["linux", "macos", "ios"] as const) {
      app = fakeApp(platform);
      try {
        await keySupport();
        html = render("/settings/accounts", true, engine, space);
        expect(html).not.toContain(">Add security key<");
        expect(html).toContain("use security keys or passkeys yet");
        expect(unlock()).not.toContain("Use security key");
        expect(unlock()).toContain("use security keys or passkeys yet");
      } finally {
        app.restore();
        await keySupport();
      }
    }
  });

  test("without a sync engine the section offers nothing to add", () => {
    const html = render("/settings/accounts", false);
    expect(html).toContain("No accounts yet");
    expect(html).not.toContain("Add CalDAV account");
  });

  test("a CalDAV account lists its task lists with stop and add actions", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    const keep = {
      run: async (input: RunInput) => ({
        state: input.account.state,
        remote: {},
        meta: [],
        done: [],
        warnings: [],
      }),
    };
    const engine = await Sync.open(space, store, { caldav: keep });
    const chores = createProject({ name: "Chores", order: 1 }, "chores", 1);
    const account = await engine.addAccount(
      {
        kind: "caldav",
        name: "Nextcloud",
        url: "https://dav.example.com",
        username: "sam",
        order: 0,
      },
      "app-password",
      {
        home: "/cal/sam/",
        calendars: [{ projectId: "chores", name: "Chores", state: { href: "/cal/sam/chores/" } }],
      },
      { projects: { put: [chores] } }
    );
    await space.addProject({ name: "Sub", parentId: "chores" });
    let html = render("/settings/accounts", true, engine, space);
    expect(html).toContain("Task lists");
    expect(html).toContain('aria-label="Stop syncing Chores"');
    expect(html).toContain("Add task lists");
    // New projects may go to the CalDAV account; shared data only to Taskies accounts.
    expect(html).toContain("New projects go to");
    expect(html).not.toContain("Labels, filters and settings sync with");
    // The choice row reads the chosen account: here the CalDAV one is a target new projects take.
    const target = /New projects go to<\/span><span class="pref-summary">([^<]*)</;
    expect(html.match(target)?.[1]).toBe("This device only");
    await space.setDefaultAccount(account.id);
    html = render("/settings/accounts", true, engine, space);
    expect(html.match(target)?.[1]).toBe("Nextcloud");
  });

  test("accounts can be renamed from settings and from the sidebar heading", async () => {
    expect(render("/settings/accounts")).toContain('aria-label="Rename Work server"');
    const sidebar = render("/inbox");
    expect(sidebar).toContain('aria-label="Options for Work server"');
    // The local group has no menu.
    expect(sidebar).not.toContain('aria-label="Options for On this device"');

    const account = sync?.getState().accounts[0];
    if (!account || !sync) throw new Error("account expected");
    const ui: Ui = {
      today: "2026-12-05",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      showHelp: () => undefined,
      notify: () => undefined,
      run: async (action) => {
        await action();
        return true;
      },
    };
    const dialog = renderToString(
      <UiContext.Provider value={ui}>
        <SyncContext.Provider value={sync}>
          <RenameDialog open account={account} onClose={() => undefined} />
        </SyncContext.Provider>
      </UiContext.Provider>
    );
    expect(dialog).toContain("Rename Work server");
    expect(dialog).toContain('value="Work server"');
    expect(dialog).toContain("Name in the sidebar");

    await sync.renameAccount(account.id, "  Office  ");
    expect(render("/inbox")).toContain("Options for Office");
    await sync.renameAccount(account.id, "Work server");
  });

  test("the password unlock is offered only where the server offers password sign-in", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    const engine = await Sync.open(space, store, {});
    const header = createVault("correct horse battery", 1).vault;
    const account = await engine.addAccount(
      { kind: "taskies", name: "Vault server", url: "https://tasks.example.com", order: 0 },
      "token"
    );
    const ui: Ui = {
      today: "2026-12-05",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      showHelp: () => undefined,
      notify: () => undefined,
      run: async (action) => {
        await action();
        return true;
      },
    };
    const slots = (offered: boolean) =>
      renderToString(
        <UiContext.Provider value={ui}>
          <SyncContext.Provider value={engine}>
            <Slots account={account} header={{ ...header, epoch: 1 }} offered={offered} />
          </SyncContext.Provider>
        </UiContext.Provider>
      );
    const summary = "Signing in with your password unlocks too";
    expect(slots(true)).toContain(summary);
    expect(slots(false)).not.toContain(summary);
  });
});
