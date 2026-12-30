// Self-signup with approval and password recovery: the API calls, what they send, and what the
// recovery keeps in storage.

import type { EnrollmentResponse } from "@rsauth/contracts";
import { beforeAll, describe, expect, test } from "@rstest/core";
import { loadTestCrypto } from "@test/domain";
import { adminClient } from "@web/sync/admin";
import {
  AuthError,
  decideSignup,
  endedNote,
  enroll,
  forgotPassword,
  requestSignup,
  resetPassword,
  reviewSignup,
} from "@web/sync/auth";
import {
  finishRecovery,
  forget,
  RECOVERY_KEY,
  type RecoveryEnrollment,
  recover,
  remember,
  waiting,
} from "@web/sync/recovery";

const SERVER = "https://auth.example";
const PASSWORD = "correct horse battery";
const LINK = "abcdefghijklmnopqrstuvwxyz";

// The ristretto255 base point: a valid group element for the fake server's messages.
const POINT = Buffer.from("4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY", "base64url");

const USER = { id: "u1", username: "jane", displayName: "Jane", pending: true };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A server that answers each call with the next response, recording what it was sent. */
function server(...responses: Response[]) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> | undefined }[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ url, init, body });
    return responses.shift() ?? json({ error: "unexpected" }, 500);
  };
  return { calls, fetcher };
}

function bearer(init: RequestInit | undefined): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.authorization;
}

class MapStore {
  readonly items = new Map<string, string>();
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
}

beforeAll(async () => {
  await loadTestCrypto();
});

describe("signup request", () => {
  test("sends the trimmed address and note with the pending session", async () => {
    const { calls, fetcher } = server(json({ data: {} }));
    await requestSignup(
      SERVER,
      "pending-token",
      { email: " jane@example.com ", note: " Hi " },
      fetcher
    );
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/signup`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(bearer(calls[0]?.init)).toBe("Bearer pending-token");
    expect(calls[0]?.body).toEqual({ email: "jane@example.com", note: "Hi" });
  });

  test("leaves out an empty address and note", async () => {
    const { calls, fetcher } = server(json({ data: {} }));
    await requestSignup(SERVER, "t", { email: " ", note: "" }, fetcher);
    expect(calls[0]?.body).toEqual({});
  });

  test("a server without requests answers 404", async () => {
    const { fetcher } = server(json({ error: "Not found" }, 404));
    const error = await requestSignup(SERVER, "t", {}, fetcher).catch((caught) => caught);
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).status).toBe(404);
  });
});

describe("signup decision", () => {
  const REVIEW = {
    data: {
      user: USER,
      verdict: "approve",
      method: "password",
      email: "jane@example.com",
      emailVerified: false,
      requestedAt: "2026-12-01T10:00:00Z",
      expiresAt: "2026-12-08T10:00:00Z",
    },
  };

  test("review posts the link's token, with the administrator's session when there is one", async () => {
    const { calls, fetcher } = server(json(REVIEW), json(REVIEW));
    const review = await reviewSignup(SERVER, LINK, "admin-token", fetcher);
    await reviewSignup(SERVER, LINK, undefined, fetcher);
    expect(review.verdict).toBe("approve");
    expect(review.emailVerified).toBe(false);
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/signup/review`);
    expect(calls[0]?.body).toEqual({ token: LINK });
    expect(bearer(calls[0]?.init)).toBe("Bearer admin-token");
    expect(bearer(calls[1]?.init)).toBeUndefined();
  });

  test("decide posts to its own path and returns the verdict", async () => {
    const { calls, fetcher } = server(json({ data: { user: USER, verdict: "reject" } }));
    const decision = await decideSignup(SERVER, LINK, "admin-token", fetcher);
    expect(decision.verdict).toBe("reject");
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/signup/decide`);
    expect(calls[0]?.body).toEqual({ token: LINK });
  });

  test("a spent link fails with its code", async () => {
    const { fetcher } = server(json({ error: "Invalid", code: "INVALID_CODE" }, 401));
    const error = await reviewSignup(SERVER, LINK, undefined, fetcher).catch((caught) => caught);
    expect((error as AuthError).code).toBe("INVALID_CODE");
  });
});

describe("password recovery", () => {
  test("forgot posts the address and captcha, then returns the request and lifetime", async () => {
    const { calls, fetcher } = server(
      json({ data: { expiresInSecs: 600, request: "request-1" } }, 202)
    );
    expect(
      await forgotPassword(
        SERVER,
        { email: " jane@example.com ", captcha: "captcha-answer" },
        fetcher
      )
    ).toEqual({ expiresInSecs: 600, request: "request-1" });
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/password/forgot`);
    expect(calls[0]?.body).toEqual({ email: "jane@example.com", captcha: "captcha-answer" });
  });

  const ENDED = { passkeysEnded: 1, signInEmail: "jane@example.com", contentNeedsKey: true };
  const EXPIRES = "2026-12-01T10:00:00Z";
  const RESET = {
    data: {
      enrollment: "enroll-1",
      expiresAt: EXPIRES,
      user: {
        ...USER,
        id: "00000000-0000-4000-8000-000000000001",
        role: "user",
        disabled: false,
        createdAt: EXPIRES,
        updatedAt: EXPIRES,
      },
      ...ENDED,
    } satisfies EnrollmentResponse,
  };

  test("reset sends the code with its address, or the token alone", async () => {
    const { calls, fetcher } = server(json(RESET), json(RESET));
    await resetPassword(
      SERVER,
      { email: " jane@example.com ", code: " ABCD-EFGH-E35D ", request: "request-1" },
      fetcher
    );
    expect(await resetPassword(SERVER, { token: LINK }, fetcher)).toEqual(RESET.data);
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/password/reset`);
    expect(calls[0]?.body).toEqual({
      email: "jane@example.com",
      code: "ABCDEFGH",
      request: "request-1",
    });
    expect(calls[1]?.body).toEqual({ token: LINK });
    expect(calls[1]?.init.redirect).toBe("error");
  });

  test("rejects malformed input before sending a request", async () => {
    const { calls, fetcher } = server();
    await expect(
      forgotPassword(SERVER, { email: "not-an-address" }, fetcher)
    ).rejects.toMatchObject({
      name: "AuthError",
      status: 400,
      code: "VALIDATION_ERROR",
      field: "email",
    });
    await expect(resetPassword(SERVER, { token: "" }, fetcher)).rejects.toMatchObject({
      name: "AuthError",
      status: 400,
      code: "VALIDATION_ERROR",
    });
    expect(calls).toHaveLength(0);
  });

  test("keeps recovery throttling and invalid server replies as typed errors", async () => {
    const { fetcher } = server(
      json(
        { error: "Try again later.", code: "RATE_LIMITED", details: { retryAfterSecs: 30 } },
        429
      ),
      json({ data: { expiresInSecs: "600" } }, 202)
    );
    await expect(
      forgotPassword(SERVER, { email: "jane@example.com" }, fetcher)
    ).rejects.toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
      wait: 30,
    });
    await expect(
      forgotPassword(SERVER, { email: "jane@example.com" }, fetcher)
    ).rejects.toMatchObject({
      name: "AuthError",
      status: 202,
      message: "This does not look like a Taskies server.",
    });
  });

  test("a code bound to another server stays on the device", async () => {
    const { calls, fetcher } = server();
    await expect(
      resetPassword(
        "https://other.example",
        { email: "jane@example.com", code: "ABCD-EFGH-E35D", request: "request-1" },
        fetcher
      )
    ).rejects.toMatchObject({ code: "INVALID_CODE", field: "code" });
    expect(calls).toHaveLength(0);
  });

  function enrolling() {
    const answer = Buffer.concat([POINT, POINT]).toString("base64url");
    return json({
      data: {
        registration: "reg-1",
        registrationResponse: answer,
        username: "jane",
        expiresAt: EXPIRES,
      },
    });
  }

  for (const action of ["email", "finish", "administrator"]) {
    test.each([false, true])(
      `a refused ${action} reset protects the last factor (separate reset: %s)`,
      async (administratorMfaReset) => {
        const refused = json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
        const setup = json({
          data: {
            needsSetup: false,
            accessTokenChoice: false,
            emailCaptcha: false,
            endToEndByDefault: false,
            passwordMinLength: 15,
            registration: "off",
            methods: ["password", "email"],
            passwordRecovery: true,
            administratorPasswordEnrollment: true,
            administratorMfaReset,
          },
        });
        const before = action === "finish" ? [enrolling()] : [];
        const { calls, fetcher } = server(...before, refused, setup);
        const request =
          action === "email"
            ? resetPassword(SERVER, { token: LINK }, fetcher)
            : action === "finish"
              ? enroll(SERVER, "enroll-1", PASSWORD, fetcher, 15)
              : adminClient(SERVER, "admin-token", fetcher).resetPassword(USER.id);
        const failure = await request.catch((error: AuthError) => error);
        if (!(failure instanceof AuthError)) throw new Error("Expected the reset to be refused");
        expect(failure).toMatchObject({ status: 403, code: "FORBIDDEN" });
        expect(failure.message).toContain("last second factor");
        expect(failure.message).toContain("another sign-in method");
        expect(failure.message.includes("separately")).toBe(administratorMfaReset);
        expect(calls.at(-1)?.url).toBe(`${SERVER}/api/auth/setup`);
        expect(calls.at(-1)?.body).toBeUndefined();
        expect(bearer(calls.at(-1)?.init)).toBeUndefined();
        expect(calls).toHaveLength(before.length + 2);
      }
    );
  }

  test("refusal still explains the last factor if deployment settings cannot be read", async () => {
    const { fetcher } = server(json({ error: "Forbidden", code: "FORBIDDEN" }, 403), json({}, 500));
    const failure = await resetPassword(SERVER, { token: LINK }, fetcher).catch(
      (error: AuthError) => error
    );
    if (!(failure instanceof AuthError)) throw new Error("Expected the reset to be refused");
    expect(failure.message).toContain("last second factor");
    expect(failure.message).not.toContain("administrator");
  });

  test("an unrelated refusal is not treated as a lost factor", async () => {
    const { fetcher, calls } = server(
      json({ error: "Confirm your identity", code: "STEP_UP_REQUIRED" }, 403)
    );
    await expect(resetPassword(SERVER, { token: LINK }, fetcher)).rejects.toMatchObject({
      code: "STEP_UP_REQUIRED",
      message: "Confirm your identity",
    });
    expect(calls).toHaveLength(1);
  });

  test("enroll sets the password over OPAQUE, never sending it", async () => {
    const { calls, fetcher } = server(enrolling(), json({ data: ENDED }));
    expect(await enroll(SERVER, "enroll-1", PASSWORD, fetcher, 15)).toEqual({
      ...ENDED,
      username: "jane",
    });
    expect(calls.map((call) => call.url)).toEqual([
      `${SERVER}/api/auth/opaque/enroll/start`,
      `${SERVER}/api/auth/opaque/enroll/finish`,
    ]);
    expect(calls[0]?.body?.enrollment).toBe("enroll-1");
    expect(JSON.stringify(calls.map((call) => call.body))).not.toContain(PASSWORD);
  });

  test("enrollment uses the server's configured minimum before sending the token", async () => {
    const { calls, fetcher } = server(
      json({
        data: {
          needsSetup: false,
          accessTokenChoice: false,
          emailCaptcha: false,
          endToEndByDefault: false,
          administratorMfaReset: false,
          administratorPasswordEnrollment: false,
          registration: "off",
          methods: ["password"],
          passwordRecovery: false,
          passwordMinLength: 24,
        },
      })
    );
    await expect(enroll(SERVER, "enroll-1", PASSWORD, fetcher)).rejects.toMatchObject({
      field: "password",
      message: "Password must be at least 24 characters long.",
    });
    expect(calls.map((call) => ({ url: call.url, body: call.body }))).toEqual([
      { url: `${SERVER}/api/auth/setup`, body: undefined },
    ]);
  });

  test("a short new password leaves the recovery link unredeemed", async () => {
    const held: { redeemed?: RecoveryEnrollment } = {};
    const { calls, fetcher } = server();
    await expect(recover(SERVER, LINK, PASSWORD, held, fetcher, 24)).rejects.toMatchObject({
      field: "password",
    });
    expect(calls).toHaveLength(0);
    expect(held.redeemed).toBeUndefined();
  });

  test("code recovery reports both revocations once and shows the current access state", async () => {
    const { fetcher } = server(
      json(RESET),
      enrolling(),
      json({ data: { passkeysEnded: 2, contentNeedsKey: false } })
    );
    const redeemed = await resetPassword(
      SERVER,
      { email: "jane@example.com", code: "ABCD-EFGH-E35D", request: "request-1" },
      fetcher
    );
    const set = await finishRecovery(SERVER, redeemed, PASSWORD, fetcher, 15);
    expect(set).toEqual({ username: "jane", passkeysEnded: 3, contentNeedsKey: false });
    expect(endedNote(set)).toBe(
      "Passkeys no longer sign in: add them again under Two-step sign-in."
    );
  });

  test("link recovery keeps the enrollment and its revocations through a retry", async () => {
    const held: { redeemed?: RecoveryEnrollment } = {};
    const first = server(json(RESET), json({ error: "down" }, 500));
    const failed = await recover(SERVER, LINK, PASSWORD, held, first.fetcher, 15).catch((c) => c);
    expect(failed).toBeInstanceOf(AuthError);
    expect(held.redeemed).toMatchObject({ enrollment: "enroll-1", passkeysEnded: 1 });
    const second = server(enrolling(), json({ data: { ...ENDED, passkeysEnded: 0 } }));
    const set = await recover(SERVER, LINK, PASSWORD, held, second.fetcher, 15);
    expect(set).toEqual({
      ...ENDED,
      username: "jane",
    });
    expect(endedNote(set)).toBe(
      "Passkeys no longer sign in: add them again under Two-step sign-in. Codes mailed to jane@example.com can still sign in."
    );
    expect(second.calls.map((call) => call.url)).toEqual([
      `${SERVER}/api/auth/opaque/enroll/start`,
      `${SERVER}/api/auth/opaque/enroll/finish`,
    ]);
    expect(held.redeemed).toBeUndefined();
  });
});

describe("recovery storage", () => {
  test("remembers the server and address, never a code or token", () => {
    const store = new MapStore();
    remember(store, { server: SERVER, email: "jane@example.com" }, 600, 1_000);
    const raw = store.items.get(RECOVERY_KEY) ?? "";
    expect(JSON.parse(raw)).toEqual({
      server: SERVER,
      email: "jane@example.com",
      expiresAt: 601_000,
    });
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["email", "expiresAt", "server"]);
    expect(waiting(store, 2_000)?.server).toBe(SERVER);
  });

  test("an expired recovery is dropped", () => {
    const store = new MapStore();
    remember(store, { server: SERVER, email: "jane@example.com" }, 10, 0);
    expect(waiting(store, 10_000)).toBeNull();
    expect(store.items.has(RECOVERY_KEY)).toBe(false);
  });

  test("garbage is dropped and forget clears the entry", () => {
    const store = new MapStore();
    store.setItem(RECOVERY_KEY, "{not json");
    expect(waiting(store)).toBeNull();
    expect(store.items.has(RECOVERY_KEY)).toBe(false);
    remember(store, { server: SERVER, email: "a@b.c" }, 60);
    forget(store);
    expect(waiting(store)).toBeNull();
  });
});
