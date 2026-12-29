// Opt in with the existing disposable Taskies, two-account CalDAV, and EteSync fixtures.
import { expect, test } from "@rstest/core";
import { mainKey, newSalt, readLogin, signupBody } from "@taskies/wasm/etesync";
import { loadTestCaldav, loadTestCrypto, loadTestDomain, loadTestEtesync } from "@test/domain";
import { MemoryStore } from "@web/store/memory";
import { register, wipe } from "@web/sync/auth";
import { CaldavAdapter, calendarProjects, discover, startState } from "@web/sync/caldav";
import { Sync } from "@web/sync/engine";
import { EtesyncAdapter } from "@web/sync/etesync";
import { projectAccounts } from "@web/sync/outbox";
import { TaskiesAdapter } from "@web/sync/taskies";
import { inScope, NO_SCOPE } from "@web/views/scope";
import { todaySections } from "@web/views/select";
import { Workspace } from "@web/workspace/workspace";

const taskies = process.env.TASKIES_TEST_URL ?? "";
const setupToken = process.env.TASKIES_TEST_SETUP_TOKEN ?? "";
const etesync = (process.env.ETESYNC_TEST_URL ?? "").replace(/\/+$/, "");
const calendars = [
  {
    name: "Work Calendar Account",
    credentials: [
      process.env.CALDAV_TEST_URL ?? "",
      process.env.CALDAV_TEST_USER ?? "",
      process.env.CALDAV_TEST_PASSWORD ?? "",
    ] as const,
  },
  {
    name: "Personal Calendar Account",
    credentials: [
      process.env.CALDAV_TEST_OTHER_URL ?? "",
      process.env.CALDAV_TEST_OTHER_USER ?? "",
      process.env.CALDAV_TEST_OTHER_PASSWORD ?? "",
    ] as const,
  },
];
const live = Boolean(
  taskies &&
    setupToken &&
    etesync &&
    calendars.every(({ credentials }) => credentials.every(Boolean))
);

test.skipIf(!live)(
  "combines four live sync accounts and local tasks in Today while isolating source filters",
  async () => {
    await Promise.all([loadTestDomain(), loadTestCrypto(), loadTestCaldav(), loadTestEtesync()]);
    expect(calendars[0].credentials[1]).not.toBe(calendars[1].credentials[1]);
    expect(new URL(calendars[0].credentials[0]).origin).toBe(
      new URL(calendars[1].credentials[0]).origin
    );
    const nonce = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const username = `four${nonce}`;
    const password = crypto.randomUUID();
    const signed = await register(taskies, {
      username,
      displayName: username,
      password,
      setupToken,
    });
    const token = signed.outcome.token;
    wipe(signed);
    const salt = newSalt();
    const key = mainKey(salt, password);
    const response = await fetch(`${etesync}/api/v1/authentication/signup/`, {
      method: "POST",
      headers: { "content-type": "application/msgpack", accept: "application/msgpack" },
      body: signupBody(key, username, `${username}@example.com`, salt) as BodyInit,
    });
    expect(response.status).toBe(200);
    const session = readLogin(key, new Uint8Array(await response.arrayBuffer()));
    const eteSecret = JSON.stringify({
      token: session.token,
      accountKey: session.accountKey,
      mainKey: key,
    });
    const projectName = `Combined Acceptance ${nonce}`;
    const today = "2026-12-10";
    const expected = new Map([
      ["Managed Tasks", "Managed Taskies notes"],
      [calendars[0].name, "Work CalDAV notes"],
      [calendars[1].name, "Personal CalDAV notes"],
      ["Encrypted Lists", "EteSync notes"],
    ]);

    async function open(readExisting: boolean) {
      const store = new MemoryStore();
      const workspace = await Workspace.open(store);
      const engine = await Sync.open(workspace, store, {
        taskies: new TaskiesAdapter(),
        caldav: new CaldavAdapter(),
        etesync: new EtesyncAdapter(),
      });
      const managed = await engine.addAccount(
        { kind: "taskies", name: "Managed Tasks", url: taskies, order: 0 },
        token
      );
      expect(engine.encryption(managed.id)).toMatchObject({ access: "server", unlocked: true });
      for (const { name, credentials } of calendars) {
        const [url, user, secret] = credentials;
        const { home, calendars: found } = await discover(...credentials);
        const picked = readExisting
          ? calendarProjects(
              found.filter(({ name }) => name === projectName),
              [],
              Date.now(),
              () => crypto.randomUUID()
            )
          : [];
        if (readExisting) expect(picked).toHaveLength(1);
        await engine.addAccount(
          { kind: "caldav", name, url, username: user, order: 1 },
          secret,
          startState(
            picked.map(({ calendar, project }) => ({ calendar, projectId: project.id })),
            home
          ),
          { projects: { put: picked.map(({ project }) => project) } }
        );
      }
      await engine.addAccount(
        { kind: "etesync", name: "Encrypted Lists", url: etesync, username, order: 3 },
        eteSecret
      );
      const local = await workspace.addTask({
        title: "Review Plan",
        notes: readExisting ? "Reader-only notes" : "Writer-only notes",
        due: { date: today, time: null },
      });
      return { workspace, engine, local };
    }

    async function check({ workspace, engine, local }: Awaited<ReturnType<typeof open>>) {
      await engine.runAll(true);
      const { accounts, status } = engine.getState();
      expect(accounts.map(({ kind }) => kind)).toEqual(["taskies", "caldav", "caldav", "etesync"]);
      for (const { id } of accounts) {
        expect(status[id]?.status).toBe("synced");
        expect(engine.pending(id)).toBe(0);
      }
      const snapshot = workspace.snapshot();
      const owners = projectAccounts(snapshot.projects);
      const sameSource = (task: (typeof snapshot.tasks)[number]) =>
        accounts.find(({ id }) => id === owners.get(task.projectId))?.name ?? "Local";
      const inToday = (accountId?: string | null) =>
        todaySections(inScope(snapshot.tasks, { ...NO_SCOPE, accountId }, snapshot.projects), today)
          .today;

      expect(snapshot.tasks).toHaveLength(5);
      expect(new Set(snapshot.tasks.map(({ id }) => id)).size).toBe(5);
      expect(
        inToday()
          .map((task) => [sameSource(task), task.title, task.notes])
          .sort()
      ).toEqual(
        [...expected, ["Local", local.notes]]
          .map(([name, notes]) => [name, "Review Plan", notes])
          .sort()
      );
      for (const { id, name } of accounts) {
        expect(inToday(id).map(({ notes }) => notes)).toEqual([expected.get(name)]);
      }
      expect(inToday(null).map(({ id }) => id)).toEqual([local.id]);
    }

    const writer = await open(false);
    for (const account of writer.engine.getState().accounts) {
      const project = await writer.workspace.addProject({ name: projectName, account: account.id });
      await writer.workspace.addTask({
        projectId: project.id,
        title: "Review Plan",
        notes: expected.get(account.name),
        due: { date: today, time: null },
      });
    }
    await check(writer);
    await check(await open(true));
  },
  60_000
);
