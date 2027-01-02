import { beforeAll, expect, test } from "@rstest/core";
import { exportBackup, openBackup, planImport } from "@taskies/wasm/backup";
import { loadTestBackup, loadTestCaldav, loadTestCrypto, loadTestDomain } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { Sync } from "@web/sync/engine";
import type { Adapter, RunInput, RunOutput } from "@web/sync/types";
import { INBOX, Workspace } from "@web/workspace/workspace";

beforeAll(async () => {
  await loadTestDomain();
  await loadTestBackup();
  await loadTestCaldav();
  await loadTestCrypto();
});

async function device() {
  const store = new MemoryStore();
  const workspace = await Workspace.open(store);
  const sent: string[] = [];
  const adapter: Adapter = {
    run: async ({ changes }: RunInput): Promise<RunOutput> => {
      for (const { entry, data } of changes) {
        sent.push(`${entry.kind}:${data ? "put" : "delete"}`);
      }
      return {
        state: {},
        remote: {},
        meta: [],
        done: changes.map(({ entry }) => entry.id),
        warnings: [],
      };
    },
  };
  const sync = await Sync.open(
    workspace,
    store,
    { taskies: adapter },
    { id: () => crypto.randomUUID() }
  );
  const connect = async () =>
    (
      await sync.addAccount(
        { kind: "taskies", name: "Server", url: "https://tasks.example.com", order: 0 },
        "token"
      )
    ).id;
  return { workspace, sync, sent, connect };
}

test("restoring an app backup keeps the account that labels and settings follow", async () => {
  const { workspace, sync, sent, connect } = await device();
  await workspace.addLabel("errand");
  await workspace.setParallelTimers(true);
  const backup = openBackup(exportBackup(workspace.snapshot(), { app: "test", now: 1 }));
  // The backup is a day old: since then the person connected an account for labels and settings.
  const id = await connect();
  await workspace.setHomeAccount(id);
  await workspace.addLabel("garden");
  await sync.run(id);
  sent.length = 0;
  const plan = planImport(backup.data, workspace.snapshot(), {
    mode: "replace",
    now: 2,
    inbox: INBOX,
  });
  await workspace.importBackup(plan.change);
  await sync.run(id);
  expect({ home: workspace.settings().homeAccount, sent: sent.sort() }).toEqual({
    home: id,
    sent: ["labels:delete"],
  });
});

test("replacing with a backup without settings keeps device account choices", async () => {
  const { workspace, connect } = await device();
  const id = await connect();
  await workspace.setHomeAccount(id);
  await workspace.setDefaultAccount(id);
  await workspace.setParallelTimers(true);
  const backup = openBackup(
    exportBackup({ ...workspace.snapshot(), settings: [] }, { app: "test", now: 1 })
  );
  const plan = planImport(backup.data, workspace.snapshot(), {
    mode: "replace",
    now: 2,
    inbox: INBOX,
  });
  await workspace.importBackup(plan.change);
  expect(workspace.settings()).toMatchObject({ homeAccount: id, defaultAccount: id });
  expect(workspace.settings().parallelTimers).toBeUndefined();
});

test("a backup of another device does not bring that device's account ids", async () => {
  const old = await device();
  const oldId = await old.connect();
  await old.workspace.setDefaultAccount(oldId);
  await old.workspace.setHomeAccount(oldId);
  await old.workspace.addLabel("errand");
  const backup = openBackup(exportBackup(old.workspace.snapshot(), { app: "test", now: 1 }));

  const fresh = await device();
  const id = await fresh.connect();
  const plan = planImport(backup.data, fresh.workspace.snapshot(), {
    mode: "merge",
    now: 2,
    inbox: INBOX,
  });
  await fresh.workspace.importBackup(plan.change);
  const project = await fresh.workspace.addProject("New");
  expect({
    home: fresh.workspace.settings().homeAccount,
    default: fresh.workspace.settings().defaultAccount,
    project: project.account,
    known: fresh.sync.getState().accounts.map((account) => account.id),
  }).toMatchObject({ home: undefined, default: undefined, project: undefined, known: [id] });
});
