import { afterEach, beforeAll, expect, test } from "@rstest/core";
import type { PushChange } from "@taskies/contracts";
import { loadTestCrypto } from "@test/domain";
import { FakeWorker, standIns } from "@test/opaque";
import { Peer, PeerError, peerBase } from "@web/sync/peer";

const BASE = "https://habits.example.org/site";
const ENABLED = { app: "habits", enabled: true };
const USER = { id: "u1", username: "sam", displayName: "Sam", pending: false };
const CHANGE: PushChange = {
  kind: "habits",
  id: "walk",
  data: { id: "walk", reminder: "08:00" },
  base: 2,
  updatedAt: 123,
};
const ACCEPTED = { kind: "habits", id: "walk", seq: 5, revived: false };
const ROW = { kind: "completions", id: "event", seq: 4, updatedAt: 112, data: null };
const PAGE = { cursor: 4, accepted: [ACCEPTED], rejected: [], pull: [ROW], more: true };

beforeAll(loadTestCrypto);
afterEach(() => FakeWorker.reset());

function stub(...answers: unknown[]) {
  return stubPeer("habits", answers);
}

function stubPeer(app: "habits" | "milestones", answers: unknown[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const controller = new AbortController();
  const peer = new Peer(
    BASE,
    controller.signal,
    async (url, init = {}) => {
      calls.push({ url, init });
      const answer = answers.shift();
      return answer instanceof Response ? answer : Response.json(answer);
    },
    app
  );
  return { calls, peer, controller };
}

test("server identity preserves deployment paths and requires secure transport except loopback", () => {
  expect(peerBase(" HTTPS://HABITS.EXAMPLE.ORG:443/site/// ")).toBe(BASE);
  for (const host of ["localhost", "127.0.0.1", "[::1]"])
    expect(peerBase(`http://${host}:3000/`)).toBe(`http://${host}:3000`);
  for (const address of [
    "",
    "http://example.org",
    "https://name@example.org",
    "https://@example.org",
    "https://example.org:bad",
    `${BASE}?`,
    `${BASE}#`,
    `${BASE}\\path`,
    BASE + "a".repeat(2048),
  ]) {
    expect(() => peerBase(address)).toThrow(PeerError);
  }
});

test("pairing checks opt-in and advertised password support before sending a username", async () => {
  for (const answer of [{ ...ENABLED, enabled: false }, { ...ENABLED, app: "taskies" }, {}]) {
    const { peer, calls } = stub(answer);
    await expect(peer.pair("sam", "secret")).rejects.toMatchObject({ status: 403 });
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/api/v1/links/taskies`]);
  }
  const { peer, calls } = stub(ENABLED, {
    data: { needsSetup: false, registration: "off", passwordRecovery: false, methods: ["oidc"] },
  });
  await expect(peer.pair("sam", "secret")).rejects.toThrow("unavailable");
  expect(calls).toHaveLength(2);
});

test("pairing uses OPAQUE and confines the session to explicit bearer requests", async () => {
  FakeWorker.install(standIns().clients);
  const { peer, calls } = stub(
    ENABLED,
    {
      data: {
        needsSetup: false,
        registration: "off",
        passwordRecovery: false,
        methods: ["password"],
      },
    },
    { data: { login: "challenge", credentialResponse: "response" } },
    { data: { token: "session", expiresAt: "2030-01-01T00:00:00Z", user: USER } },
    { data: USER },
    new Response(null, { status: 204 })
  );
  expect(await peer.pair("sam", "secret")).toEqual({
    token: "session",
    userId: "u1",
    createsTasks: false,
  });
  expect(await peer.subject("session")).toBe("u1");
  await peer.logout("session");
  expect(calls.map((c) => c.url.slice(BASE.length))).toEqual([
    "/api/v1/links/taskies",
    "/api/auth/setup",
    "/api/auth/opaque/login/start",
    "/api/auth/opaque/login/finish",
    "/api/auth/me",
    "/api/auth/logout",
  ]);
  expect(JSON.stringify(calls)).not.toContain("secret");
  for (const [index, { init }] of calls.entries()) {
    expect(init).toMatchObject({
      redirect: "error",
      maxRedirections: 0,
      credentials: "omit",
      cache: "no-store",
    });
    expect(new Headers(init.headers).get("authorization")).toBe(
      index < 4 ? null : "Bearer session"
    );
  }
  expect(FakeWorker.all[0].terminated).toBe(true);
});

test("a marked exchange can accept writes beyond a partial page and pull tombstones", async () => {
  const { peer, calls } = stub(PAGE);
  expect(await peer.exchange("session", 2, [CHANGE])).toEqual(PAGE);
  expect(calls).toHaveLength(1);
  const [{ url, init }] = calls;
  expect(url).toBe(`${BASE}/api/v1/sync`);
  expect(init.method).toBe("POST");
  expect(new Headers(init.headers).get("X-Taskies-Link")).toBe("1");
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer session");
  expect(JSON.parse(String(init.body))).toEqual({ cursor: 2, push: [CHANGE] });
});

test("preserves conflict winners and unmapped fields", async () => {
  const current = {
    seq: 3,
    updatedAt: 111,
    data: { id: "walk", name: "Walk", extra: { color: "red" } },
  };
  const page = {
    ...PAGE,
    accepted: [],
    rejected: [{ kind: "habits", id: "walk", reason: "conflict", current }],
    pull: [{ kind: "habits", id: "walk", ...current }, ROW],
  };
  expect(await stub(page).peer.exchange("session", 2, [CHANGE])).toEqual(page);
});

test("invalid pages never acknowledge pending work", async () => {
  for (const answer of [
    {},
    { ...PAGE, cursor: 2, pull: [] },
    { ...PAGE, cursor: 1, pull: [], more: false },
    { ...PAGE, pull: [{ ...ROW, kind: "tasks" }] },
    { ...PAGE, pull: [{ ...ROW, data: { id: "other" } }] },
    { ...PAGE, pull: [ROW, ROW] },
    { ...PAGE, accepted: [] },
    { ...PAGE, accepted: [ACCEPTED, ACCEPTED] },
    { ...PAGE, accepted: [{ ...ACCEPTED, id: "other" }] },
    { ...PAGE, accepted: [], rejected: [{ kind: "habits", id: "walk", reason: "conflict" }] },
    { ...PAGE, rejected: [{ kind: "habits", id: "walk", reason: "invalid" }] },
  ])
    await expect(stub(answer).peer.exchange("session", 2, [CHANGE])).rejects.toThrow(
      "invalid sync"
    );
});

test("rejects foreign, duplicate and oversized pushes without network activity", async () => {
  const { peer, calls } = stub();
  for (const push of [[{ ...CHANGE, kind: "tasks" }], [CHANGE, CHANGE], Array(501).fill(CHANGE)]) {
    await expect(peer.exchange("session", 2, push)).rejects.toThrow(PeerError);
  }
  expect(calls).toHaveLength(0);
});

test("propagates revocation and expiry without retries or server error text", async () => {
  for (const status of [401, 403]) {
    const { peer, calls } = stub(Response.json({ error: "private" }, { status }));
    const run = peer.exchange("session", 2, [CHANGE]);
    await expect(run).rejects.toMatchObject({ status });
    await expect(run).rejects.not.toThrow("private");
    expect(calls).toHaveLength(1);
  }
});

test("cancellation stops requests and discards late answers", async () => {
  const { peer, calls, controller } = stub(PAGE);
  const run = peer.exchange("session", 2, [CHANGE]);
  controller.abort();
  await expect(run).rejects.toThrow(PeerError);
  expect(calls[0].init.signal?.aborted).toBe(true);
  await expect(peer.enabled()).rejects.toThrow(PeerError);
  expect(calls).toHaveLength(1);
});

test("an unsupported sign-in challenge drops the worker holding the rekey password", async () => {
  FakeWorker.install(standIns().clients);
  const { peer } = stub(
    ENABLED,
    {
      data: {
        needsSetup: false,
        registration: "off",
        passwordRecovery: false,
        methods: ["password"],
      },
    },
    { data: { login: "challenge", credentialResponse: "response" } },
    Response.json(
      {
        data: {
          status: "mfa_required",
          challenge: "step",
          factors: ["totp"],
          expiresAt: "2030-01-01T00:00:00Z",
          rekey: "grant",
        },
      },
      { status: 202 }
    )
  );
  await expect(peer.pair("sam", "secret")).rejects.toThrow("another sign-in step");
  expect(FakeWorker.all[0].terminated).toBe(true);
});

test("sign-in errors preserve HTTP status and hide server messages", async () => {
  const { peer } = stub(ENABLED, Response.json({ error: "private" }, { status: 401 }));
  await expect(peer.pair("sam", "secret")).rejects.toMatchObject({
    status: 401,
    message: "Check your Habits username and password.",
  });
});

test("a redirect cannot act as the enabled capability", async () => {
  const { peer, calls } = stub(Response.redirect(BASE), ENABLED);
  await expect(peer.pair("sam", "secret")).rejects.toThrow(PeerError);
  expect(calls).toHaveLength(1);
});

test("Milestones requires an explicit pull capability and never sends writes", async () => {
  const capability = { app: "milestones", enabled: true, mode: "pull" };
  for (const answer of [
    ENABLED,
    { ...capability, enabled: false },
    { ...capability, mode: "sync" },
  ]) {
    const { peer, calls } = stubPeer("milestones", [answer]);
    await expect(peer.pair("sam", "secret")).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(1);
  }
  const task = { kind: "tasks", id: "item", seq: 1, updatedAt: 112, data: { id: "item" } };
  const page = { pull: [task], accepted: [], rejected: [], more: false, cursor: 1 };
  const { peer, calls } = stubPeer("milestones", [capability, page]);
  await peer.enabled();
  await expect(peer.exchange("session", 0, [{ ...task, base: 1 }])).rejects.toThrow("read-only");
  expect(calls).toHaveLength(1);
  expect(await peer.exchange("session", 0, [])).toEqual(page);
  expect(new Headers(calls[1].init.headers).get("X-Taskies-Link")).toBe("1");
  await expect(
    stubPeer("milestones", [{ ...page, pull: [{ ...task, kind: "habits" }] }]).peer.exchange(
      "session",
      0,
      []
    )
  ).rejects.toThrow("invalid sync response");
});
