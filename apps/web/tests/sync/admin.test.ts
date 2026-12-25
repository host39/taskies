import { expect, test } from "@rstest/core";
import {
  ADMIN_PAGE_SIZE,
  adminAccountState,
  adminClient,
  canManage,
  readEnrollment,
} from "@web/sync/admin";
import { stepped } from "@web/sync/auth";

const server = "https://api.example.test";
const fixture = "administrator-fixture";
const user = {
  id: "fixture-user",
  username: "colleague",
  displayName: "Colleague",
  role: "user",
  disabled: false,
  pending: false,
};
const enrollment = { user, enrollment: "one-use-fixture", expiresAt: "2030-01-01T00:00:00Z" };

function transport(...responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return responses.shift() ?? new Response(null, { status: 204 });
  };
  return { calls, fetcher };
}

test("lists the chosen server's accounts and recognizes only active administrator sessions", async () => {
  const admin = { ...user, role: "administrator" };
  const wire = transport(
    Response.json({ data: admin }),
    Response.json({ items: [user], total: 26 })
  );
  const api = adminClient(server, fixture, wire.fetcher);
  expect(canManage(await api.self())).toBe(true);
  expect(canManage(user)).toBe(false);
  expect(canManage({ ...admin, disabled: true })).toBe(false);
  expect(canManage({ ...admin, pending: true })).toBe(false);
  expect(await api.list(25)).toEqual({ items: [user], total: 26 });
  expect(wire.calls.map(({ url }) => url)).toEqual([
    `${server}/api/auth/me`,
    `${server}/api/admin/users?offset=25&limit=${ADMIN_PAGE_SIZE}`,
  ]);
  expect(
    wire.calls.every(
      ({ init }) =>
        new Headers(init?.headers).get("authorization") === `Bearer ${fixture}` &&
        init?.redirect === "error"
    )
  ).toBe(true);
});

test("invites a regular user and disables the same account after step-up", async () => {
  const wire = transport(
    Response.json({ data: enrollment }, { status: 201 }),
    Response.json({ code: "STEP_UP_REQUIRED", error: "Confirm your identity" }, { status: 401 }),
    new Response(null, { status: 204 }),
    Response.json({ data: { ...user, disabled: true } })
  );
  const api = adminClient(server, fixture, wire.fetcher);
  expect(await api.invite(" colleague ", " Colleague ")).toEqual(enrollment);
  await stepped(
    server,
    fixture,
    async () => ({ code: "123456" }),
    () => api.change(user.id, "disable"),
    wire.fetcher
  );
  expect(
    wire.calls.map(({ url, init }) => [
      url.replace(server, ""),
      init?.method,
      init?.body && JSON.parse(String(init.body)),
    ])
  ).toEqual([
    [
      "/api/admin/users/invite",
      "POST",
      { username: "colleague", displayName: "Colleague", role: "user" },
    ],
    ["/api/admin/users/fixture-user", "PATCH", { disabled: true }],
    ["/api/auth/mfa/step-up", "POST", { code: "123456" }],
    ["/api/admin/users/fixture-user", "PATCH", { disabled: true }],
  ]);
});

test("targets each requested account update through the mounted admin API", async () => {
  const wire = transport();
  const api = adminClient(server, fixture, wire.fetcher);
  for (const action of [
    "approve",
    "enable",
    "unlock",
    "removeEmail",
    "resetFactors",
    "delete",
  ] as const) {
    await api.change(user.id, action);
  }
  expect(
    wire.calls.map(({ url, init }) => [
      url.replace(`${server}/api/admin/users/fixture-user`, ""),
      init?.method,
      init?.body && JSON.parse(String(init.body)),
    ])
  ).toEqual([
    ["/approve", "POST", undefined],
    ["", "PATCH", { disabled: false }],
    ["/unlock", "POST", undefined],
    ["", "PATCH", { removeEmail: true }],
    ["/mfa", "DELETE", undefined],
    ["", "DELETE", undefined],
  ]);
});

test("account rows distinguish approval, timed lockout, and disablement", () => {
  const expiry = "2030-01-01T00:00:00Z";
  const until = Date.parse(expiry);
  expect(adminAccountState({ ...user, pending: true })).toBe("Pending Approval");
  expect(adminAccountState({ ...user, lockedUntil: expiry }, until - 1)).toBe("Locked");
  expect(adminAccountState({ ...user, lockedUntil: expiry }, until)).toBe("Active");
  expect(adminAccountState({ ...user, pending: true, disabled: true })).toBe("Disabled");
});

test("reads only a complete fragment for a web server with a supported transport", () => {
  const fragment = (url: string) =>
    `#${new URLSearchParams({ server: url, token: enrollment.enrollment })}`;
  expect(readEnrollment(fragment(server))).toEqual({ server, token: enrollment.enrollment });
  expect(readEnrollment(fragment("http://127.0.0.1:3000"))?.server).toBe("http://127.0.0.1:3000");
  expect(readEnrollment(fragment("http://api.example.test"))).toBeNull();
  expect(readEnrollment("#token=one-use-fixture")).toBeNull();
  expect(readEnrollment(fragment("https://name@api.example.test"))).toBeNull();
});
