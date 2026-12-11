// Password sign-in over OPAQUE: the API calls, and that the password never leaves the device.

import { beforeAll, describe, expect, test } from "@rstest/core";
import { AuthError, register, setupStatus, signIn } from "@web/sync/auth";
import { loadTestCrypto } from "@web/testing/domain";

const SERVER = "https://tasks.example.com";
const PASSWORD = "correct horse battery";

// The ristretto255 base point: a valid group element for the fake server's messages.
const POINT = Buffer.from("4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY", "base64url");

const SESSION = {
  data: {
    token: "session-token",
    expiresAt: "2027-01-01T00:00:00Z",
    user: { id: "u1", username: "jane", displayName: "Jane" },
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A server that answers each call with the next response, recording what it was sent. */
function server(...responses: Response[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : {} });
    return responses.shift() ?? json({ error: "unexpected" }, 500);
  };
  return { calls, fetcher };
}

function sent(calls: { body: unknown }[]): string {
  return JSON.stringify(calls.map((call) => call.body));
}

beforeAll(async () => {
  await loadTestCrypto();
});

describe("password sign-in", () => {
  test("sign-up sends a registration request and record, never the password", async () => {
    const answer = Buffer.concat([POINT, POINT]).toString("base64url");
    const { calls, fetcher } = server(
      json({ data: { registration: "reg-1", registrationResponse: answer, expiresAt: "x" } }),
      json(SESSION, 201)
    );
    const session = await register(
      SERVER,
      { username: "jane", password: PASSWORD, displayName: "Jane", setupToken: " setup " },
      fetcher
    );
    expect(session.token).toBe("session-token");
    expect(calls.map((call) => call.url)).toEqual([
      `${SERVER}/api/auth/opaque/register/start`,
      `${SERVER}/api/auth/opaque/register/finish`,
    ]);
    expect(Object.keys(calls[0]?.body ?? {}).sort()).toEqual(["registrationRequest", "username"]);
    expect(calls[1]?.body).toMatchObject({
      registration: "reg-1",
      displayName: "Jane",
      setupToken: "setup",
    });
    expect(calls[1]?.body.registrationRecord).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sent(calls)).not.toContain(PASSWORD);
  });

  test("a short new password fails before anything is sent", async () => {
    const { calls, fetcher } = server();
    const error = await register(
      SERVER,
      { username: "jane", password: "short", displayName: "Jane" },
      fetcher
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).field).toBe("password");
    expect(calls).toHaveLength(0);
  });

  test("a response the password does not open stops before the finish", async () => {
    // Evaluated element, masking nonce, masked response, server nonce, key share, MAC.
    const response = Buffer.alloc(320, 7);
    POINT.copy(response, 0);
    POINT.copy(response, 224);
    const { calls, fetcher } = server(
      json({
        data: {
          login: "login-1",
          credentialResponse: response.toString("base64url"),
          expiresAt: "x",
        },
      })
    );
    const error = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(AuthError);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/opaque/login/start`);
    expect(Object.keys(calls[0]?.body ?? {}).sort()).toEqual(["credentialRequest", "username"]);
    expect(sent(calls)).not.toContain(PASSWORD);
  });

  test("a refused start shows the server's error", async () => {
    const { fetcher } = server(
      json(
        { error: "Too many attempts.", code: "RATE_LIMITED", details: { retryAfterSecs: 30 } },
        429
      )
    );
    const error = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).wait).toBe(30);
  });

  test("a second sign-in step (202) says so instead of a wrong server", async () => {
    const { fetcher } = server(json({ data: { challenge: "c1", methods: ["totp"] } }, 202));
    const error = await setupStatus(SERVER, fetcher).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).code).toBe("MFA_REQUIRED");
    expect((error as AuthError).message).toContain("second sign-in step");
  });
});
