// The accounts section and the sidebar's account groups render with a sync engine.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { type Account, createProject } from "@taskies/wasm";
import { FakeKey, fakeApp, fakeBrowser } from "@test/authenticator";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault } from "@test/milestones";
import { renderPage } from "@test/render";
import { testVault } from "@test/vault";
import { Slots, UnlockDialog } from "@web/components/Accounts/Encryption";
import { RenameDialog } from "@web/components/Accounts/RenameDialog";
import { type Ui, UiContext } from "@web/components/Shell/ui";
import { AppRouter } from "@web/routes";
import { MemoryStore } from "@web/store/memory";
import { CredentialsLocked } from "@web/store/types";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { milestonesPairPrefix } from "@web/sync/milestones-pairing";
import { type RunInput, SyncError } from "@web/sync/types";
import { keySupport } from "@web/sync/webauthn";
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
  const vault = testVault().header;
  locked = await Sync.open(lockedSpace, other, {
    taskies: {
      run: async () => ({
        state: { cursor: 3, vault: vault.kid },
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

/** The first account's own page, where its status, actions and task lists are. */
function detail(engine = sync, space = workspace): Promise<string> {
  const first = engine?.getState().accounts[0];
  return render(`/settings/accounts?account=${first?.id ?? ""}`, true, engine, space);
}

function render(path: string, withSync = true, engine = sync, space = workspace): Promise<string> {
  return renderPage(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceContext.Provider value={space}>
        <SyncContext.Provider value={withSync ? engine : null}>
          <AppRouter notices={{ memory: false, persistence: "persisted" }} />
        </SyncContext.Provider>
      </WorkspaceContext.Provider>
    </MemoryRouter>
  );
}

/** An account whose adapter supplies its current vault key during sync. */
async function keepKey(space: Workspace, id: string) {
  const account: Account = {
    id,
    kind: "taskies",
    name: "Vault server",
    url: "https://tasks.example.com",
    username: "",
    order: 0,
    state: { cursor: 1, vault: "k1" },
    createdAt: 1,
    updatedAt: 1,
  };
  await space.applyRemote(
    {},
    {
      accounts: { put: [account] },
      secrets: {
        put: [{ id, secret: "token" }],
      },
    }
  );
}

/** What a device remembers of an account that only its devices can open. */
const PERSONAL = { kid: "k1", epoch: 2, verifier: "v", access: "end_to_end" as const };

describe("accounts", () => {
  test("settings list accounts by name and status; each opens its own page", async () => {
    const html = await render("/settings/accounts");
    expect(html).toContain("Taskies | Accounts and Sync");
    expect(html).toContain("Work server");
    expect(html).toContain("Offline · Taskies");
    expect(html).not.toContain("Sign Out");
    const page = await detail();
    expect(page).toContain("The server cannot be reached.");
    expect(page).toContain("Sign Out");
    expect(page).toContain('href="/settings/apps"');
    const apps = await render("/settings/apps");
    expect(apps).toContain("Connect Habits");
    expect(apps).not.toContain("Habits Password");
    expect(page).not.toContain("Add Account");
    expect(page).toMatch(/aria-label="Back"[^>]*href="\/settings\/accounts"/);
    // With an account, the kinds wait behind Add Account.
    expect(html).toContain("Add Account");
    expect(html).not.toContain("Taskies Server");
    expect(html).toContain("Default for New Projects");
    expect(html).toContain("Default for Labels and Settings");
  });

  test("adding is a step of its own: the kinds, then the form, each with Back one level up", async () => {
    const kinds = await render("/settings/accounts?add=new");
    for (const kind of ["Taskies Server", "CalDAV", "EteSync"]) {
      expect(kinds).toContain(`>${kind}<`);
    }
    expect(kinds).not.toContain("Default for New Projects");
    expect(kinds).toMatch(/aria-label="Back"[^>]*href="\/settings\/accounts"/);
    const form = await render("/settings/accounts?add=etesync");
    expect(form).toContain("Learn More About EteSync");
    expect(form).not.toContain("Add Account");
    expect(form).toMatch(/aria-label="Back"[^>]*href="\/settings\/accounts"/);
  });

  test("shows the verified name of a Taskies account even when signed out", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    const account: Account = {
      id: "alice",
      kind: "taskies",
      name: "Work",
      url: "https://tasks.example.com",
      username: "",
      state: null,
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    await store.write(
      {},
      {
        accounts: { put: [account] },
        secrets: {
          put: [
            {
              id: "identity:taskies:alice",
              secret: JSON.stringify({
                server: account.url,
                subject: "alice-id",
                name: "Alice Owner",
              }),
            },
          ],
        },
      }
    );
    const engine = await Sync.open(space, store, {});
    expect(await detail(engine, space)).toContain("Alice Owner");
  });

  test("the sidebar groups projects by account with a status dot", async () => {
    const html = await render("/inbox");
    expect(html).toContain(">Local</button>");
    expect(html).toMatch(/aria-expanded="true" aria-controls="sidebar-source-account-/);
    const local = html.indexOf("Garden");
    const heading = html.indexOf("Work server");
    const synced = html.indexOf("Reports");
    expect(local).toBeLessThan(heading);
    expect(heading).toBeLessThan(synced);
    expect(html).toContain('data-status="offline"');
    expect(html).toContain(">Offline</span>");
  });

  test("shows the owner beside a joined project's name", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    const joined: Account = {
      id: "shared-account",
      kind: "taskies",
      name: "Work Server",
      url: "https://tasks.example.com",
      username: "",
      state: {
        cursor: 1,
        shares: { reports: { owner: "owner-id", role: "editor", ownerName: "Alex Example" } },
      },
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    await space.addProject("Reports");
    await space.applyRemote(
      {
        projects: {
          put: [
            {
              id: "reports",
              name: "Reports",
              account: joined.id,
              parentId: null,
              color: "",
              inbox: false,
              order: 0,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
      },
      { accounts: { put: [joined] } }
    );
    const engine = await Sync.open(space, store, {});
    const html = (await render("/inbox", true, engine, space)).replaceAll("<!-- -->", "");
    expect(html).toContain(">· Alex Example</span>");
  });

  test("Habits shows its own status and only the paired account’s projects", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    const engine = await Sync.open(space, store, {});
    const add = (name: string) =>
      engine.addAccount(
        { kind: "taskies", name, url: `https://${name}.example.com`, order: 0 },
        "token"
      );
    const work = await add("work");
    const home = await add("home");
    const reports = await space.addProject({ name: "Reports", account: work.id });
    await space.addProject({ name: "Monthly", parentId: reports.id });
    await space.addProject({ name: "Garden", account: home.id });
    await space.addProject("Local");
    const link: NonNullable<ReturnType<Sync["links"]["view"]>> = {
      server: "https://habits.example.com",
      status: "error",
      message: "Habits is unavailable.",
      habits: [
        { id: "walk", name: "Walk" },
        { id: "read", name: "Read", taskId: "task" },
      ],
    };
    Object.assign(engine.links, {
      view: (account: string) => (account === work.id ? link : undefined),
    });
    const linked = () => render("/settings/apps", true, engine, space);
    const page = await linked();
    const choices = page.match(/<select[^>]*name="project"[^>]*>(.*?)<\/select>/)?.[1];
    expect(choices).toContain("Reports");
    expect(choices).toContain("Monthly");
    expect(choices).not.toContain("Garden");
    expect(choices).not.toContain("Local");
    expect(page).toContain('value="walk"');
    expect(page).not.toContain('value="read"');
    expect(page).toContain('aria-label="Unlink Read"');
    expect(page).toContain("Retry");
    expect(page).toContain("Disconnect Habits");
    expect(page).toContain("Forget on This Device");
    const sidebar = await render("/inbox", true, engine, space);
    expect(sidebar).toContain("Habits is unavailable.");
    expect(page).toContain("Connect Habits");

    link.status = "paused";
    const paused = await linked();
    expect(paused).toContain("Resume Sync");
    expect(paused).not.toContain("Link Habit");
    link.status = "signedOut";
    const again = await linked();
    expect(again).toContain("Sign In to Habits");
    expect(again).not.toContain("Sync Habits Now");
    expect(again).toContain("Forget on This Device");
  });

  test("a single source needs no heading", async () => {
    const space = await Workspace.open(new MemoryStore());
    const project = await space.addProject("Local project");
    await space.addTask({ title: "Local task", projectId: project.id });
    const html = await render("/inbox", false, undefined, space);
    expect(html).toContain("Local project");
    expect(html).not.toContain(">Local</button>");
  });

  test("expired Milestones links show recovery without stale details or sync actions", async () => {
    const store = new MemoryStore();
    const local = await Workspace.open(store);
    const seed = await Sync.open(local, store, {});
    const { id } = await seed.addAccount(
      { kind: "taskies", name: "Team", url: "https://tasks.example.com", order: 0 },
      "account"
    );
    const project = await local.addProject({ name: "Work", account: id });
    await local.applyRemote(
      {},
      {
        secrets: {
          put: [
            {
              id: milestonesPairPrefix + id,
              secret: JSON.stringify({
                version: 1,
                binding: {
                  taskies: "https://tasks.example.com",
                  server: "https://plan.example.com",
                  owner: "owner",
                  userId: "planner",
                  token: null,
                },
                pairs: [],
                project: {
                  localProjectId: project.id,
                  remoteProjectId: "01934567-89ab-7cde-8fab-123456789ab1",
                  remoteTitle: "Stale title",
                },
              }),
            },
          ],
        },
      }
    );
    seed.stop();
    const space = await Workspace.open(store);
    const engine = await Sync.open(space, store, {
      taskies: {
        run: async ({ account }) => ({
          state: account.state,
          memory: milestonesVault(),
          remote: {},
          meta: [],
          done: [],
          warnings: [],
        }),
      },
    });
    try {
      await engine.run(id, true);
      const html = await render("/settings/apps", true, engine, space);
      expect(html).toContain("Sign In to Milestones Again");
      expect(html).toContain("https://plan.example.com");
      expect(html).not.toContain("Choose What to Link");
      expect(html).not.toContain("Stale title");
      expect(await render("/inbox", true, engine, space)).toContain("Sign in to Milestones again.");
    } finally {
      engine.stop();
    }
  });

  test("paired project status displays both project identities and the last confirmed sync", async () => {
    const store = new MemoryStore();
    const local = await Workspace.open(store);
    const seed = await Sync.open(local, store, {});
    const { id } = await seed.addAccount(
      { kind: "taskies", name: "Team", url: "https://tasks.example.com", order: 0 },
      "account"
    );
    const project = await local.addProject({ name: "Local work", account: id });
    const remoteProject = "01934567-89ab-7cde-8fab-123456789ab1";
    const saved = "2026-12-20T14:00:00.000Z";
    await local.applyRemote(
      {},
      {
        secrets: {
          put: [
            {
              id: milestonesPairPrefix + id,
              secret: JSON.stringify({
                version: 1,
                pairs: [],
                binding: {
                  taskies: "https://tasks.example.com",
                  server: "https://plan.example.com",
                  owner: "owner",
                  userId: "planner",
                  token: "secret-not-for-project-settings",
                },
                project: {
                  localProjectId: project.id,
                  remoteProjectId: remoteProject,
                  remoteTitle: "Remote plan",
                  lastTaskSyncAt: Date.parse(saved),
                },
              }),
            },
          ],
        },
      }
    );
    seed.stop();

    const space = await Workspace.open(store);
    let access: "server" | "end_to_end" = "server";
    const engine = await Sync.open(space, store, {
      taskies: {
        run: async ({ account }) => ({
          state: account.state,
          memory: milestonesVault(access),
          remote: {},
          meta: [],
          done: [],
          warnings: [],
        }),
      },
    });
    try {
      await engine.run(id, true);
      const html = await render("/settings/apps", true, engine, space);
      expect(html).toContain("Local work");
      expect(html).toContain(project.id);
      expect(html).toContain("Remote plan");
      expect(html).toContain(remoteProject);
      expect(html).toContain("https://plan.example.com");
      expect(html).toContain("Last Confirmed Task Sync");
      expect(html.toLowerCase()).toContain(`datetime="${saved.toLowerCase()}"`);
      expect(html).toContain("Remove Project Pairing");
      expect(html).not.toContain("secret-not-for-project-settings");

      access = "end_to_end";
      await engine.run(id, true);
      const unavailable = await render("/settings/apps", true, engine, space);
      expect(unavailable).toContain("Milestones needs your Taskies server");
      expect(unavailable).toContain("Forget Milestones on This Device");
      expect(unavailable).toContain("Connect Habits");
      expect(unavailable).not.toContain("Remote plan");
      expect(unavailable).not.toContain("secret-not-for-project-settings");
    } finally {
      engine.stop();
    }
  });

  test("each Taskies account says who can open it", async () => {
    const html = await detail();
    expect(html).toContain("Who Can Open My Data");
    expect(html).toContain("Enable End-to-End Encryption");
    expect(html).toContain("the server can open your data");
    expect(html).not.toContain("Stop Sharing When a Key Changes");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"/);
    expect(html).not.toContain("Change Passphrase");
  });

  test("a locked account offers to unlock or start over and shows nothing secret", async () => {
    const html = await detail(locked, lockedSpace);
    expect(html).toContain("Private server");
    expect(html).toContain("Unlock");
    expect(html).toContain("Start Over");
    expect(html).not.toContain("Change Passphrase");
    const apps = await render("/settings/apps", true, locked, lockedSpace);
    expect(apps).not.toContain("Connect Habits");
  });

  test("an unlocked account lists its key vault's slots", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    await keepKey(space, "acc-1");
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
    let stopsOnChange = false;
    const engine = await Sync.open(
      space,
      store,
      {
        taskies: {
          run: async () => ({
            state: { cursor: 1, vault: "k1" },
            remote: {},
            meta: [],
            done: [],
            warnings: [],
            key: { kid: "k1", key: "secret" },
            memory: PERSONAL,
            sharing: { stopsOnChange, notices: [] },
            vault: { scheme: "rsauth/v1", kid: "k1", epoch: 2, verifier: "v", seal: "s", slots },
          }),
        },
      },
      { id: () => "acc-1" }
    );
    await engine.run("acc-1");
    let html = await detail(engine, space);
    expect(html).toContain("Change Passphrase");
    expect(html).toContain("Spare");
    expect(html).toContain("Stop Sharing When a Key Changes");
    expect(html).toContain("you see a notice and sharing goes on.");
    expect(html).toContain("Last used");
    expect(html).toContain("Make a New Recovery Key");
    // The last recovery key stays.
    expect(html).not.toContain('aria-label="Remove Spare"');
    expect(html).toContain('aria-label="Remove Passphrase"');

    stopsOnChange = true;
    slots = [recovery, { ...recovery, id: "s3", label: "Safe" }];
    await engine.run("acc-1");
    html = await detail(engine, space);
    expect(html).toContain('aria-label="Remove Spare"');
    expect(html).toContain('aria-label="Remove Safe"');
    expect(html).toContain("you share nothing more with them until you compare the codes.");
    expect(html).not.toContain("Change Passphrase");
  });

  test("security keys are listed, added, and offered at unlock where the browser can", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    await keepKey(space, "acc-2");
    const passphrase = {
      id: "s1",
      kind: "passphrase" as const,
      scheme: "rsauth/v1",
      label: "Passphrase",
      wrap: "w",
      lastUsedAt: null,
    };
    const recovery = { ...passphrase, id: "s2", kind: "recovery_key" as const, label: "Spare" };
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
            state: { cursor: 1, vault: "k1" },
            remote: {},
            meta: [],
            done: [],
            warnings: [],
            key: { kid: "k1", key: "secret" },
            memory: PERSONAL,
            vault: {
              scheme: "rsauth/v1",
              kid: "k1",
              epoch: 2,
              verifier: "v",
              seal: "s",
              slots: [passphrase, blue, recovery],
            },
          }),
        },
      },
      { id: () => "acc-2" }
    );
    await engine.run("acc-2");
    const account = engine.account("acc-2") as Account;
    const unlock = () =>
      renderToString(
        <SyncContext.Provider value={engine}>
          <UnlockDialog open account={account} onClose={() => undefined} />
        </SyncContext.Provider>
      );

    // Without WebAuthn: listed and removable, but nothing to add or touch.
    await keySupport();
    let html = await detail(engine, space);
    expect(html).toContain("Blue key");
    expect(html).toMatch(/Security key( for tasks\.example\.com)? · Never used/);
    expect(html).toContain('aria-label="Remove Blue key"');
    // Any slot can go while a recovery key remains, the passphrase too.
    expect(html).toContain('aria-label="Remove Passphrase"');
    expect(html).not.toContain(">Add Security Key<");
    expect(unlock()).not.toContain("Use Security Key");

    let browser = fakeBrowser(new FakeKey("blue"));
    try {
      await keySupport();
      html = await detail(engine, space);
      expect(html).toContain(">Add Security Key<");
      expect(html).toContain("Security key · Never used");
      expect(unlock()).toContain("Use Security Key");
      // A slot bound to another relying party is not offered here.
      browser.restore();
      browser = fakeBrowser(new FakeKey("blue"), { hostname: "other.example.com" });
      await keySupport();
      expect(unlock()).not.toContain("Use Security Key");
      html = await detail(engine, space);
      expect(html).toContain("Security key for tasks.example.com · Never used");
    } finally {
      browser.restore();
      await keySupport();
    }

    // The Android app reaches keys through Credential Manager, for the server's hostname.
    let app = fakeApp("android");
    try {
      await keySupport();
      html = await detail(engine, space);
      expect(html).toContain(">Add Security Key<");
      expect(html).toContain("Security key · Never used");
      expect(unlock()).toContain("Use Security Key");
    } finally {
      app.restore();
    }

    // Android below 9 has the Credential Manager path but no passkeys: say why, too.
    app = fakeApp("android");
    app.unavailable = true;
    try {
      await keySupport();
      html = await detail(engine, space);
      expect(html).not.toContain(">Add Security Key<");
      expect(html).toContain("use security keys or passkeys yet");
      expect(unlock()).not.toContain("Use Security Key");
      expect(unlock()).toContain("use security keys or passkeys yet");
    } finally {
      app.restore();
      await keySupport();
    }

    // The other apps say why there are no keys instead of offering a button that fails.
    for (const platform of ["linux", "macos"] as const) {
      app = fakeApp(platform);
      try {
        await keySupport();
        html = await detail(engine, space);
        expect(html).not.toContain(">Add Security Key<");
        expect(html).toContain("use security keys or passkeys yet");
        expect(unlock()).not.toContain("Use Security Key");
        expect(unlock()).toContain("use security keys or passkeys yet");
      } finally {
        app.restore();
        await keySupport();
      }
    }
  });

  test("without a sync engine the section offers nothing to add", async () => {
    const html = await render("/settings/accounts", false);
    expect(html).toContain("No accounts yet");
    expect(html).not.toContain(">CalDAV<");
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
    let html = await detail(engine, space);
    expect(html).toContain("Task Lists");
    expect(html).not.toContain("Linked Apps");
    expect(html).toContain('aria-label="Stop syncing Chores"');
    expect(html).toContain("Add Task Lists");
    // New projects may go to the CalDAV account; shared data only to Taskies accounts.
    html = await render("/settings/accounts", true, engine, space);
    expect(html).toContain("Default for New Projects");
    expect(html).not.toContain("Default for Labels and Settings");
    // The choice row reads the chosen account: here the CalDAV one is a target new projects take.
    const target = /Default for New Projects<\/span><span class="pref-summary">([^<]*)</;
    expect(html.match(target)?.[1]).toBe("This device only");
    await space.setDefaultAccount(account.id);
    html = await render("/settings/accounts", true, engine, space);
    expect(html.match(target)?.[1]).toBe("Nextcloud");
  });

  test("accounts can be renamed from settings and from the sidebar heading", async () => {
    expect(await detail()).toContain('aria-label="Rename Work server"');
    const sidebar = await render("/inbox");
    expect(sidebar).toContain('aria-label="Options for Work server"');
    // The local group has no menu.
    expect(sidebar).not.toContain('aria-label="Options for On this device"');

    const account = sync?.getState().accounts[0];
    if (!account || !sync) throw new Error("account expected");
    const ui: Ui = {
      deleteRecords: () => undefined,
      today: "2026-12-05",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      openSearch: () => undefined,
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
    expect(dialog).toContain("Name in the Sidebar");

    await sync.renameAccount(account.id, "  Office  ");
    expect(await render("/inbox")).toContain("Options for Office");
    await sync.renameAccount(account.id, "Work server");
  });

  test("the password unlock is offered only where the server offers password sign-in", async () => {
    const store = new MemoryStore();
    const space = await Workspace.open(store);
    const engine = await Sync.open(space, store, {});
    const header = testVault().header;
    const account = await engine.addAccount(
      { kind: "taskies", name: "Vault server", url: "https://tasks.example.com", order: 0 },
      "token"
    );
    const ui: Ui = {
      deleteRecords: () => undefined,
      today: "2026-12-05",
      openTask: () => undefined,
      quickAdd: () => undefined,
      editFilter: () => undefined,
      openSearch: () => undefined,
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
            <Slots account={account} header={header} offered={offered} />
          </SyncContext.Provider>
        </UiContext.Provider>
      );
    const summary = "Signing in with your password unlocks too";
    expect(slots(true)).toContain(summary);
    expect(slots(false)).not.toContain(summary);
  });
});

test("a locked device offers no misleading reconnect or remove action", async () => {
  const store = new MemoryStore();
  const space = await Workspace.open(store);
  await keepKey(space, "locked-device");
  const rows = await store.loadDevice();
  store.loadDevice = async () => {
    throw new CredentialsLocked({ ...rows, secrets: [] });
  };
  const engine = await Sync.open(space, store, {});
  try {
    const page = await detail(engine, space);
    expect(page).toContain("Device Credentials Locked");
    expect(page).toContain("Unlock the secret store");
    expect(page).not.toContain("Sign In");
    expect(page).not.toContain("Remove Vault server");
  } finally {
    engine.stop();
  }
});
