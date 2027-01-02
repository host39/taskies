import { afterEach, beforeAll, expect, rstest, test } from "@rstest/core";
import {
  apiRoutes,
  type PushChange,
  type SyncResponse,
  syncRequestSchema,
} from "@taskies/contracts";
import type { Access } from "@taskies/wasm/crypto";
import { loadTestCrypto, loadTestDomain } from "@test/domain";
import { milestonesVault } from "@test/milestones";
import { MemoryStore } from "@web/store/memory";
import { CredentialsLocked } from "@web/store/types";
import { identityKey } from "@web/sync/account-identity";
import { Sync } from "@web/sync/engine";
import { habitsPrefix } from "@web/sync/habits-links";
import { complete, intentSchema, returnSection } from "@web/sync/signin";
import type { Adapter } from "@web/sync/types";
import { Workspace } from "@web/workspace/workspace";

const TASKIES = "https://tasks.example.org";
const HABITS = "https://habits.example.org";
const MILESTONES = "https://milestones.example.org";
const now = () => new Date(2026, 1, 6, 12).getTime();
const today = "2026-02-06";
const tomorrow = "2026-02-07";

beforeAll(async () => {
  await Promise.all([loadTestDomain(), loadTestCrypto()]);
});
afterEach(() => {
  rstest.unstubAllGlobals();
  rstest.restoreAllMocks();
});

function page(cursor: number, push: PushChange[]): SyncResponse {
  const pull =
    cursor === 0
      ? ["walk", "run"].map((id) => ({
          kind: "habits",
          id,
          seq: ++cursor,
          updatedAt: now(),
          data: {
            id,
            name: id,
            archived: false,
            schedules: [
              {
                starts: today,
                cadence: "daily",
                days: [],
                target: 1,
                perDay: 1,
                rule: "FREQ=DAILY",
              },
            ],
          },
        }))
      : [];
  const accepted = push.map(({ id, kind }) => ({ id, kind, seq: ++cursor, revived: false }));
  return { cursor, accepted, pull, rejected: [], more: false };
}

function milestonesResponse(url: string, init: RequestInit, user: string) {
  if (url === MILESTONES + apiRoutes.me)
    return Response.json({ data: { id: user, pending: false } });
  if (url === `${MILESTONES}/api/v1/links/taskies`)
    return Response.json({
      app: "milestones",
      enabled: true,
      mode: "pull",
      referenceWrites: true,
    });
  if (url === MILESTONES + apiRoutes.logout) return new Response(null, { status: 204 });
  if (url === MILESTONES + apiRoutes.sync) {
    const { cursor = 0, push = [] } = syncRequestSchema.parse(JSON.parse(String(init.body)));
    expect(push).toEqual([]);
    expect(new Headers(init.headers).get("X-Taskies-Link")).toBe("1");
    return Response.json(
      cursor === 0
        ? {
            cursor: 1,
            more: true,
            accepted: [],
            rejected: [],
            pull: [{ kind: "projects", id: "p", seq: 1, updatedAt: now(), data: { id: "p" } }],
          }
        : {
            cursor: 2,
            more: false,
            accepted: [],
            rejected: [],
            pull: [{ kind: "tasks", id: "t", seq: 2, updatedAt: now(), data: { id: "t" } }],
          }
    );
  }
  throw new Error("Unexpected Milestones request");
}

async function linked(access: Access | null = "server") {
  const store = new MemoryStore();
  const calls: string[] = [];
  const batches: PushChange[][] = [];
  const server = {
    access,
    owner: "planner",
    user: "walker",
    status: 200,
    page,
    encrypted: false,
    formChanged: false,
  };
  const adapter: Adapter = {
    async run({ changes }) {
      return {
        memory: server.access ? milestonesVault(server.access) : undefined,
        state: server.encrypted ? { vault: "key" } : {},
        locked: server.encrypted,
        formChanged: server.formChanged,
        remote: {},
        meta: [],
        warnings: [],
        done: changes.map(({ entry }) => entry.id),
      };
    },
  };
  async function open() {
    const workspace = await Workspace.open(store, now);
    const sync = await Sync.open(workspace, store, { taskies: adapter }, { now });
    return { workspace, sync };
  }
  rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url === TASKIES + apiRoutes.me)
      return Response.json({
        data: { id: server.owner, username: server.owner, displayName: "Owner", pending: false },
      });
    if (url.startsWith(MILESTONES)) return milestonesResponse(url, init, server.user);
    if (url === `${HABITS}/api/v1/links/taskies`)
      return Response.json({ app: "habits", enabled: true });
    if (url === HABITS + apiRoutes.me)
      return Response.json({ data: { id: server.user, pending: false } });
    if (url === HABITS + apiRoutes.logout) return new Response(null, { status: 204 });
    if (url === HABITS + apiRoutes.sync) {
      const { cursor = 0, push = [] } = syncRequestSchema.parse(JSON.parse(String(init.body)));
      batches.push(push);
      if (server.status !== 200) return new Response(null, { status: server.status });
      return Response.json(server.page(cursor, push));
    }
    throw new Error("Unexpected request");
  });
  const { workspace, sync } = await open();
  const { id } = await sync.connectTaskies({ name: "Tasks", url: TASKIES, order: 0 }, "token");
  const project = await workspace.addProject({ account: id, name: "Exercise" });
  await sync.links.connect(id, "habits", HABITS, "peer");
  await sync.links.select(id, "walk", project.id);
  const [task] = workspace.snapshot().tasks;
  calls.length = 0;
  batches.length = 0;
  return { workspace, sync, id, task, open, calls, batches, server, store };
}

test("an offline mark advances one recurring task and uploads once after reload", async () => {
  const { workspace, sync, task, open, calls, batches } = await linked();
  rstest.stubGlobal("navigator", { onLine: false });
  await workspace.toggleTask(task.id);
  await sync.runAll(true);
  expect(calls).toEqual([]);
  sync.stop();
  rstest.stubGlobal("navigator", { onLine: true });
  const next = await open();
  expect(next.workspace.task(task.id)).toMatchObject({
    due: { date: tomorrow },
    completedAt: null,
  });
  await next.sync.runAll(true);
  await next.sync.runAll(true);
  expect(batches).toMatchObject([
    [{ kind: "completions", data: { habitId: "walk", day: today } }],
    [],
  ]);
  expect(next.workspace.snapshot().tasks).toMatchObject([{ id: task.id, due: { date: tomorrow } }]);
});

test("a deleted habit detaches without losing local edits or retrying unrelated marks", async () => {
  const { workspace, sync, task, id, server, batches } = await linked();
  await sync.links.select(id, "run", task.projectId);
  const run = workspace.snapshot().tasks.find((item) => item.title === "run");
  if (!run) throw new Error("Missing task");
  await workspace.updateTask(task.id, { notes: "Take water" });
  await workspace.toggleTask(task.id);
  await workspace.toggleTask(run.id);
  batches.length = 0;
  server.page = (cursor, [walk, other]) => ({
    cursor: cursor + 2,
    more: false,
    pull: [{ id: "walk", kind: "habits", data: null, seq: cursor + 1, updatedAt: now() }],
    accepted: [{ id: other.id, kind: other.kind, seq: cursor + 2, revived: false }],
    rejected: [{ id: walk.id, kind: walk.kind, reason: "invalid" }],
  });
  await sync.runAll(true);
  expect(workspace.task(task.id)).toMatchObject({
    notes: "Take water",
    due: null,
    recurrence: null,
  });
  expect(workspace.task(task.id)?.links ?? []).toEqual([]);
  expect(workspace.task(run.id)).toMatchObject({ due: { date: tomorrow }, links: [{ id: "run" }] });
  server.page = page;
  await sync.runAll(true);
  expect(batches).toMatchObject([
    [{ data: { habitId: "walk" } }, { data: { habitId: "run" } }],
    [],
  ]);
});

test("pause stops requests across reload until explicit resume", async () => {
  const { sync, id, calls, open, batches } = await linked();
  await sync.links.pause(id, true);
  sync.stop();
  const next = await open();
  await next.sync.runAll(true);
  expect(calls).toEqual([]);
  await next.sync.links.pause(id, false);
  expect(batches).toEqual([[]]);
});

for (const [code, status] of [
  [401, "signedOut"],
  [403, "paused"],
] as const) {
  test(`Habits HTTP ${code} stops scheduled requests even after reload`, async () => {
    const { sync, id, calls, open, server } = await linked();
    server.status = code;
    await sync.runAll(true);
    expect(sync.links.view(id)?.status).toBe(status);
    expect(sync.getState().status[id].status).toBe("synced");
    calls.length = 0;
    sync.stop();
    const next = await open();
    await next.sync.runAll(true);
    expect(next.sync.links.view(id)?.status).toBe(status);
    expect(calls).toEqual([]);
  });
}

test("an outage leaves Taskies syncing independently and retries the same mark", async () => {
  const { sync, id, workspace, task, server, batches, store } = await linked();
  await workspace.toggleTask(task.id);
  server.status = 503;
  await sync.runAll(true);
  expect(sync.links.view(id)?.status).toBe("error");
  expect(sync.getState().status[id].status).toBe("synced");
  expect((await store.loadDevice()).outbox).toEqual([]);
  server.status = 200;
  await sync.runAll(true);
  expect(batches[0]).toHaveLength(1);
  expect(batches[1]).toEqual(batches[0]);
  expect(sync.links.view(id)?.status).toBe("synced");
});

test("a locked account pauses its links", async () => {
  const { sync, id, server, calls } = await linked();
  server.encrypted = true;
  await sync.runAll(true);
  await expect(sync.links.refresh(id)).rejects.toThrow();
  expect(calls).toEqual([]);
});

test("a linked account can reconnect only with a matching stored identity", async () => {
  const { sync, id, store, calls } = await linked();
  await sync.setSecret(id, undefined);
  await sync.setSecret(id, "replacement");
  expect(sync.secret(id)).toBe("replacement");
  await sync.setSecret(id, undefined);
  await store.write({}, { secrets: { delete: [identityKey(id)] } });
  const before = await store.loadDevice();
  calls.length = 0;
  await expect(sync.setSecret(id, "replacement")).rejects.toThrow("original sign-in");
  expect(await store.loadDevice()).toEqual(before);
  expect(calls).toEqual([]);
});

test("a link belonging to another person prevents reconnecting before token lookup", async () => {
  const { sync, id, store, calls } = await linked();
  const secret = JSON.stringify({ server: TASKIES, subject: "another", name: "Other" });
  await store.write({}, { secrets: { put: [{ id: identityKey(id), secret }] } });
  const before = await store.loadDevice();
  await expect(sync.setSecret(id, "replacement")).rejects.toThrow("original server and account");
  expect(await store.loadDevice()).toEqual(before);
  expect(calls).toEqual([]);
});

test("a damaged link blocks reconnecting before token lookup", async () => {
  const { sync, id, store, calls } = await linked();
  await store.write({}, { secrets: { put: [{ id: habitsPrefix + id, secret: "broken" }] } });
  const before = await store.loadDevice();
  await expect(sync.setSecret(id, "replacement")).rejects.toThrow("original server and account");
  expect(await store.loadDevice()).toEqual(before);
  expect(calls).toEqual([]);
});

test("a link owner changed during token verification blocks the new session", async () => {
  const { sync, id, store } = await linked();
  const key = habitsPrefix + id;
  const before = await store.loadDevice();
  const link = before.secrets.find((row) => row.id === key);
  if (!link) throw new Error("Missing Habits link");
  link.secret = JSON.stringify({ ...JSON.parse(link.secret), owner: "another" });
  const request = globalThis.fetch;
  rstest.spyOn(globalThis, "fetch").mockImplementationOnce(async (...args) => {
    await store.write({}, { secrets: { put: [link] } });
    return request(...args);
  });
  await expect(sync.setSecret(id, "replacement")).rejects.toThrow("original server and account");
  expect(sync.secret(id)).toBe("token");
  expect(await store.loadDevice()).toEqual(before);
});

test("a replacement Taskies identity cannot send queued marks to Habits", async () => {
  const { sync, id, workspace, task, server, calls } = await linked();
  await workspace.toggleTask(task.id);
  server.owner = "someone-else";
  await expect(sync.setSecret(id, "replacement")).rejects.toThrow("Owner");
  expect(sync.secret(id)).toBe("token");
  await sync.runAll(true);
  expect(sync.links.view(id)?.status).toBe("paused");
  expect(calls.filter((url) => url.startsWith(HABITS))).toEqual([]);
});

test("a changed Habits identity pauses before exchanging records", async () => {
  const { sync, id, server, batches } = await linked();
  server.user = "another";
  await sync.runAll(true);
  expect(sync.links.view(id)?.status).toBe("paused");
  expect(batches).toEqual([]);
});

test("pausing cancels in-flight sync and ignores a late acknowledgement", async () => {
  const { sync, id, workspace, task, batches, server } = await linked();
  await workspace.toggleTask(task.id);
  let paused: Promise<void> | undefined;
  server.page = (cursor, push) => {
    paused = sync.links.pause(id, true);
    return page(cursor, push);
  };
  await sync.runAll(true);
  await paused;
  expect(sync.links.view(id)?.status).toBe("paused");
  server.page = page;
  await sync.links.pause(id, false);
  expect(batches[0]).toHaveLength(1);
  expect(batches[1]).toEqual(batches[0]);
});

test("unlink keeps a plain task and explicit selection can restore its link", async () => {
  const { sync, workspace, id, task } = await linked();
  await workspace.updateTask(task.id, { notes: "keep" });
  await sync.links.unlink(id, "walk");
  expect(workspace.task(task.id)).toMatchObject({ recurrence: null, notes: "keep", links: [] });
  await sync.links.select(id, "walk", task.projectId);
  expect(workspace.snapshot().tasks).toMatchObject([
    { id: task.id, notes: "keep", recurrence: { rule: "FREQ=DAILY" }, links: [{ id: "walk" }] },
  ]);
});

test("another open client cannot undo pause or local disconnect", async () => {
  const { sync, open, id, calls } = await linked();
  const second = await open();
  await sync.links.pause(id, true);
  await second.sync.runAll(true);
  expect(calls).toEqual([]);
  expect(second.sync.links.view(id)?.status).toBe("paused");
  await second.sync.links.disconnect(id, true);
  await sync.links.pause(id, true);
  expect(sync.links.view(id)).toBeUndefined();
  expect(calls).toEqual([]);
});

test("locked credentials preserve a linked habit while ordinary tasks still work offline", async () => {
  const { sync, store, task, open, calls, id } = await linked();
  sync.stop();
  const saved = await store.loadDevice();
  const lock = rstest
    .spyOn(store, "loadDevice")
    .mockRejectedValue(new CredentialsLocked({ ...saved, secrets: [] }));
  const reopened = await open();
  const { workspace } = reopened;
  try {
    await expect(workspace.toggleTask(task.id)).rejects.toThrow("Unlock the secret store");
    await expect(workspace.completeAll(task.id)).rejects.toThrow("Unlock the secret store");
    expect(workspace.task(task.id)).toEqual(task);
    const ordinary = await workspace.addTask({ projectId: task.projectId, title: "Offline" });
    await workspace.toggleTask(ordinary.id);
    expect(workspace.task(ordinary.id)?.completedAt).toBe(now());
    expect(reopened.sync.pending(id)).toBeGreaterThan(0);
    expect(calls).toEqual([]);
  } finally {
    reopened.sync.stop();
    lock.mockRestore();
  }
  expect((await store.loadDevice()).secrets).toEqual(saved.secrets);
});

test("a paused link never silently advances the local recurrence", async () => {
  const { sync, workspace, id, task, calls } = await linked();
  await sync.links.pause(id, true);
  await expect(workspace.toggleTask(task.id)).rejects.toThrow("Resume");
  expect(workspace.task(task.id)?.due?.date).toBe(today);
  expect(calls).toEqual([]);
});

test("a server encryption transition stops the link even before the next vault read", async () => {
  const { sync, server, calls } = await linked();
  server.formChanged = true;
  await sync.runAll(true);
  expect(calls).toEqual([]);
  server.formChanged = false;
  await sync.runAll(true);
  expect(calls).toContain(HABITS + apiRoutes.sync);
});

test("local disconnect works without a peer and removes the private session", async () => {
  const { sync, store, calls, id, task, workspace } = await linked();
  await sync.links.disconnect(id, true);
  await sync.runAll(true);
  expect(sync.links.view(id)).toBeUndefined();
  expect(sync.links.url(task)).toBeUndefined();
  expect((await store.loadDevice()).secrets.map((row) => row.id)).toEqual([
    id,
    identityKey(id),
    expect.stringMatching(/^vault-memory:/),
  ]);
  expect(workspace.task(task.id)?.title).toBe("walk");
  expect(calls).toEqual([]);
});

test.each([
  ["end_to_end", "needs your Taskies server"],
  [null, "Sync your Taskies account"],
] as const)(
  "blocks discovery and revokes an issued Milestones session when access is %s",
  async (access, message) => {
    const { calls, id, sync, workspace } = await linked(access);
    const before = workspace.snapshot();
    const secrets = await workspace.deviceSecrets();
    calls.length = 0;

    await expect(sync.links.reach(id, "milestones", MILESTONES)).rejects.toThrow(message);
    expect(calls.filter((url) => url.startsWith(MILESTONES))).toEqual([]);

    await expect(sync.links.connect(id, "milestones", MILESTONES, "session")).rejects.toThrow(
      message
    );
    expect(calls.filter((url) => url.startsWith(MILESTONES))).toEqual([
      MILESTONES + apiRoutes.logout,
    ]);
    expect(sync.links.milestonesAccount(id)).toBeUndefined();
    expect(sync.links.view(id)?.status).toBe("synced");
    expect(workspace.snapshot()).toEqual(before);
    expect(await workspace.deviceSecrets()).toEqual(secrets);
    sync.stop();
  }
);

test("an existing Milestones session cannot exchange records after switching to Only My Devices", async () => {
  const { calls, id, server, sync, workspace } = await linked();
  await sync.links.connect(id, "milestones", MILESTONES, "session");
  expect(await sync.links.previewMilestones(id)).toMatchObject({ projects: 1, tasks: 1 });
  server.access = "end_to_end";
  await sync.run(id, true);
  const before = workspace.snapshot();
  const secrets = await workspace.deviceSecrets();
  calls.length = 0;

  await expect(sync.links.previewMilestones(id)).rejects.toThrow("needs your Taskies server");
  expect(calls.filter((url) => url.startsWith(MILESTONES))).toEqual([]);
  expect(workspace.snapshot()).toEqual(before);
  expect(await workspace.deviceSecrets()).toEqual(secrets);
  expect(sync.links.view(id)?.status).toBe("synced");
  sync.stop();
});

test("Milestones preview drains marked pages and leaves workspace and credentials untouched", async () => {
  const { calls, id, server, sync, workspace } = await linked();
  const before = workspace.snapshot();
  const secrets = await workspace.deviceSecrets();
  await expect(sync.links.previewMilestones(id)).rejects.toThrow("Sign in to Milestones first.");
  await sync.links.connect(id, "milestones", `${MILESTONES}/`, "session");
  expect(sync.links.milestonesAccount(id)).toEqual({ server: MILESTONES, linked: false });
  calls.length = 0;
  expect(await sync.links.previewMilestones(id)).toEqual({
    projects: 1,
    tasks: 1,
    labels: 0,
    selectable: [],
    projectChoices: [],
  });
  const verified = ["/api/v1/links/taskies", apiRoutes.me];
  expect(calls.filter((url) => url.startsWith(MILESTONES))).toEqual(
    [...verified, apiRoutes.sync, apiRoutes.sync, ...verified].map((path) => MILESTONES + path)
  );
  expect(workspace.snapshot()).toEqual(before);
  expect(await workspace.deviceSecrets()).toEqual(secrets);
  calls.length = 0;
  server.encrypted = true;
  await expect(sync.links.previewMilestones(id)).rejects.toThrow("Canceled.");
  // Locking ends the sign-in, and nothing else reaches Milestones.
  expect(calls.filter((url) => url.startsWith(MILESTONES))).toEqual([
    MILESTONES + apiRoutes.logout,
  ]);
  expect(sync.links.milestonesAccount(id)).toBeUndefined();
  sync.stop();
});

test("a sign-in the link cannot use is signed out", async () => {
  const { calls, id, server, sync } = await linked();
  server.user = "someone-else";
  await expect(sync.links.connect(id, "habits", HABITS, "other")).rejects.toThrow(
    "original server and account"
  );
  expect(calls.at(-1)).toBe(HABITS + apiRoutes.logout);
  expect(sync.links.view(id)?.status).toBe("error");
  server.encrypted = true;
  await sync.run(id, true);
  expect(sync.getState().status[id]?.status).toBe("locked");
  calls.length = 0;
  await expect(sync.links.connect(id, "milestones", MILESTONES, "session")).rejects.toThrow(
    "Open and sync your Taskies account"
  );
  expect(calls.filter((url) => url.startsWith(MILESTONES))).toEqual([
    MILESTONES + apiRoutes.logout,
  ]);
  sync.stop();
});

test("a sign-in that left the page comes back to the linked app", async () => {
  const { id, sync } = await linked();
  const session = (pending: boolean) => ({
    token: "session",
    expiresAt: "2030-01-01T00:00:00Z",
    user: { id: "walker", username: "walker", displayName: "Walker", pending },
  });
  const intent = intentSchema.parse({ kind: "link", account: id, app: "milestones" });
  const input = { server: MILESTONES, intent, method: "oidc" } as const;
  expect(returnSection(intent)).toBe("apps");
  expect((await complete(sync, { ...input, session: session(true) })).pending).toBe(true);
  expect(sync.links.milestonesAccount(id)).toBeUndefined();
  await complete(sync, { ...input, session: session(false) });
  expect(sync.links.milestonesAccount(id)?.server).toBe(MILESTONES);
  expect(sync.getState().accounts).toHaveLength(1);
  sync.stop();
});

test("a lost Milestones response recovers the exact reciprocal link once after restart", async () => {
  const { id, open, server, sync, task, workspace } = await linked();
  const remoteId = "01934567-89ab-7cde-8fab-123456789abc";
  const original = {
    id: remoteId,
    title: "Milestones task",
    notes: "Read-only notes",
    links: [{ app: "habits", server: HABITS, id: "walk" }],
  };
  let remote = original;
  let sequence = 1;
  let pushes = 0;
  rstest.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === TASKIES + apiRoutes.me)
      return Response.json({ data: { id: server.owner, pending: false } });
    if (url === MILESTONES + apiRoutes.me)
      return Response.json({ data: { id: server.user, pending: false } });
    if (url === `${MILESTONES}/api/v1/links/taskies`)
      return Response.json({
        app: "milestones",
        enabled: true,
        mode: "pull",
        referenceWrites: true,
      });
    if (url === MILESTONES + apiRoutes.logout) return new Response(null, { status: 204 });
    if (url !== MILESTONES + apiRoutes.sync) throw new Error("Unexpected request");
    expect(new Headers(init.headers).get("X-Taskies-Link")).toBe("1");
    expect(JSON.parse(String(init.body)).taskId).toBe(remoteId);
    const { push = [] } = syncRequestSchema.parse(JSON.parse(String(init.body)));
    if (push.length) {
      expect(push).toHaveLength(1);
      const [change] = push;
      expect(change).toMatchObject({ id: remoteId, kind: "tasks", base: sequence });
      expect(change.data).toMatchObject({ title: original.title, notes: original.notes });
      remote = change.data as typeof original;
      pushes++;
      sequence++;
      // The peer committed but the first response never reached the device.
      if (pushes === 1) throw new Error("Network lost after commit");
      return Response.json({
        cursor: sequence,
        more: false,
        pull: [],
        rejected: [],
        accepted: [{ id: remoteId, kind: "tasks", seq: sequence }],
      });
    }
    return Response.json({
      cursor: sequence,
      more: false,
      accepted: [],
      rejected: [],
      pull: [{ id: remoteId, kind: "tasks", seq: sequence, updatedAt: now(), data: remote }],
    });
  });

  await sync.links.connect(id, "milestones", MILESTONES, "session");
  await expect(
    sync.links.pairMilestones(id, {
      localId: task.id,
      remoteId,
    })
  ).rejects.toThrow();
  expect(workspace.task(task.id)?.links).toEqual(task.links);
  expect(sync.links.milestonesView(id)?.pending).toBe("add");
  sync.stop();

  const resumed = await open();
  await resumed.sync.links.refreshMilestones(id);
  expect(pushes).toBe(1);
  expect(resumed.sync.links.milestonesView(id)).toMatchObject({
    detail: { title: original.title, notes: original.notes },
  });
  expect(resumed.workspace.task(task.id)).toMatchObject({
    title: task.title,
    notes: task.notes,
    links: [...(task.links ?? []), { app: "milestones", server: MILESTONES, id: remoteId }],
  });
  const paired = resumed.workspace.task(task.id);
  expect(paired && resumed.sync.links.milestonesUrl(paired)).toBe(
    `${MILESTONES}/#/tasks/${remoteId}`
  );
  expect(resumed.workspace.snapshot().tasks).toHaveLength(1);

  await resumed.sync.links.refreshMilestones(id, { remove: true });
  expect(pushes).toBe(2);
  expect(remote).toEqual(original);
  expect(resumed.workspace.task(task.id)?.links).toEqual(task.links);
  if (paired) expect(resumed.sync.links.milestonesUrl(paired)).toBeUndefined();
  expect(
    (await resumed.workspace.deviceSecrets()).some((entry) => entry.id.includes("milestones"))
  ).toBe(false);
  resumed.sync.stop();
});
