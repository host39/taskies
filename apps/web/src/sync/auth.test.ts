// Password sign-in over OPAQUE: the API calls, and that the password never leaves the device.
// Then the second step of an account with two-factor authentication.

import { afterEach, beforeAll, describe, expect, test } from "@rstest/core";
import {
  AuthError,
  confirmCode,
  emailVerify,
  expired,
  isStep,
  keyOptions,
  register,
  signIn,
  startTotp,
  verifyCode,
  verifyKey,
} from "@web/sync/auth";
import { signInKey } from "@web/sync/webauthn";
import { type FakeBrowser, FakeKey, fakeBrowser } from "@web/testing/authenticator";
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
});

const STEP = {
  data: {
    status: "mfa_required",
    challenge: "challenge-1",
    factors: ["totp", "webauthn", "recovery_code", "sms"],
    expiresAt: "2027-01-01T00:00:00Z",
  },
};

let browser: FakeBrowser | undefined;
afterEach(() => {
  browser?.restore();
  browser = undefined;
});

describe("second sign-in step", () => {
  test("a 202 answer is the second step, with the factors this app knows", async () => {
    const { fetcher } = server(json(STEP, 202));
    const outcome = await emailVerify(SERVER, { email: "jane@example.com", code: "X" }, fetcher);
    expect(isStep(outcome)).toBe(true);
    if (!isStep(outcome)) return;
    expect(outcome.challenge).toBe("challenge-1");
    expect(outcome.factors).toEqual(["totp", "webauthn", "recovery_code"]);
    expect(expired(outcome, Date.parse("2026-12-31T00:00:00Z"))).toBe(false);
    expect(expired(outcome, Date.parse("2027-01-01T00:00:00Z"))).toBe(true);
  });

  test("a code finishes the sign-in with the challenge", async () => {
    const { calls, fetcher } = server(json(SESSION));
    const session = await verifyCode(SERVER, "challenge-1", " 123456 ", fetcher);
    expect(session.token).toBe("session-token");
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/mfa/verify`);
    expect(calls[0]?.body).toEqual({ challenge: "challenge-1", code: "123456" });
  });

  test("a wrong code shows the server's message", async () => {
    const { fetcher } = server(
      json({ error: "The code is invalid or has expired.", code: "INVALID_CODE" }, 401)
    );
    const error = await verifyCode(SERVER, "challenge-1", "000000", fetcher).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).code).toBe("INVALID_CODE");
    expect((error as AuthError).message).toBe("The code is invalid or has expired.");
  });

  test("a locked step says how long to wait", async () => {
    const locked = new Response(
      JSON.stringify({ error: "Too many wrong codes.", code: "MFA_LOCKED" }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "900" } }
    );
    const { fetcher } = server(locked);
    const error = await verifyCode(SERVER, "challenge-1", "000000", fetcher).catch(
      (caught: unknown) => caught
    );
    expect((error as AuthError).code).toBe("MFA_LOCKED");
    expect((error as AuthError).wait).toBe(900);
  });

  test("a security key answers the server's options and the assertion is sent", async () => {
    browser = fakeBrowser(new FakeKey("blue", false), { parse: false });
    const key = browser.key;
    const options = {
      data: {
        challenge: "Y2hhbGxlbmdl",
        timeout: 60000,
        rpId: "tasks.example.com",
        allowCredentials: [{ type: "public-key", id: key.id }],
        userVerification: "preferred",
      },
    };
    const { calls, fetcher } = server(json(options), json(SESSION));
    const request = await keyOptions(SERVER, "challenge-1", fetcher);
    const credential = await signInKey(request);
    const session = await verifyKey(SERVER, "challenge-1", credential, fetcher);
    expect(session.token).toBe("session-token");
    expect(calls.map((call) => call.url)).toEqual([
      `${SERVER}/api/auth/mfa/webauthn/begin`,
      `${SERVER}/api/auth/mfa/webauthn/finish`,
    ]);
    expect(calls[0]?.body).toEqual({ challenge: "challenge-1" });
    expect(calls[1]?.body).toMatchObject({
      challenge: "challenge-1",
      credential: { id: key.id, rawId: key.id, type: "public-key", clientExtensionResults: {} },
    });
    const sentKey = calls[1]?.body.credential as { response: Record<string, string> };
    expect(Object.keys(sentKey.response).sort()).toEqual([
      "authenticatorData",
      "clientDataJSON",
      "signature",
    ]);
  });

  test("a cancelled key says so", async () => {
    browser = fakeBrowser(new FakeKey("blue", false));
    browser.fail = "NotAllowedError";
    const error = await signInKey({
      challenge: "Y2hhbGxlbmdl",
      timeout: 60000,
      rpId: "tasks.example.com",
      allowCredentials: [],
      userVerification: "preferred",
    }).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("Cancelled");
  });

  test("enrollment starts an authenticator and confirms it with a code", async () => {
    const setup = { data: { secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/x" } };
    const { calls, fetcher } = server(json(setup), json(SESSION));
    expect((await startTotp(SERVER, "challenge-1", fetcher)).secret).toBe("JBSWY3DPEHPK3PXP");
    const session = await confirmCode(SERVER, "challenge-1", "123456", fetcher);
    expect(session.token).toBe("session-token");
    expect(calls.map((call) => call.url)).toEqual([
      `${SERVER}/api/auth/mfa/totp/begin`,
      `${SERVER}/api/auth/mfa/totp/confirm`,
    ]);
    expect(calls[1]?.body).toEqual({ challenge: "challenge-1", code: "123456" });
  });
});
