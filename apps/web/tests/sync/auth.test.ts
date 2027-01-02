// Password sign-in over OPAQUE: the API calls, and that the password never leaves the device.
// Then the second step of an account with two-factor authentication.

import { bindToServer } from "@rsauth/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "@rstest/core";
import { type FakeBrowser, FakeKey, fakeBrowser, signedChallenge } from "@test/authenticator";
import { loadTestCrypto } from "@test/domain";
import { FakeWorker, standIns } from "@test/opaque";
import {
  AuthError,
  addKey,
  beginTotp,
  changePassword,
  confirmCode,
  confirmed,
  confirmMailed,
  confirmPassword,
  emailVerify,
  endedNote,
  expired,
  finishTotp,
  forwardSession,
  isStep,
  keyCreation,
  keyOptions,
  listKeys,
  mailConfirmation,
  mfaStatus,
  newCodes,
  type Proof,
  passwordKey,
  proven,
  REKEY_WAIT_MS,
  register,
  removeEmail,
  removeKey,
  removeTotp,
  setupStatus,
  signIn,
  signOut,
  startTotp,
  stepped,
  verifyCode,
  verifyKey,
} from "@web/sync/auth";
import { keepDevice } from "@web/sync/devices";
import { registerKey, signInKey } from "@web/sync/webauthn";

const SERVER = "https://tasks.example.com";
const MAIL_SERVER = "https://auth.example";
const MAIL_CODE = "ABCD-EFGH-E35D";
const PASSWORD = "correct horse battery";

// The ristretto255 base point: a valid group element for the fake server's messages.
const POINT = Buffer.from("4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY", "base64url");

const SESSION = {
  data: {
    token: "session-token",
    expiresAt: "2027-01-01T00:00:00Z",
    user: { id: "u1", username: "jane", displayName: "Jane", pending: false },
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
  const calls: { url: string; body: Record<string, unknown>; authorization?: string }[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push({
      url,
      body: init.body ? JSON.parse(String(init.body)) : {},
      authorization: (init.headers as Record<string, string> | undefined)?.authorization,
    });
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

describe("sign-out", () => {
  test("a failed sign-out is tried once more", async () => {
    const { calls, fetcher } = server(json({ error: "down" }, 500), json({ data: {} }));
    await signOut(SERVER, "session-token", fetcher);
    expect(calls).toHaveLength(2);
  });

  test("a sign-out that keeps failing is not an error", async () => {
    const { calls, fetcher } = server(json({ error: "a" }, 500), json({ error: "b" }, 500));
    await signOut(SERVER, "session-token", fetcher);
    expect(calls).toHaveLength(2);
  });
});

describe("forward auth", () => {
  const pending = { data: { ...SESSION.data, user: { ...SESSION.data.user, pending: true } } };
  const path = (action: string) => `${SERVER}/api/auth/forward/${action}`;

  test("exchanges the portal sign-in without sending an existing Taskies token", async () => {
    const { calls, fetcher } = server(json(SESSION));
    expect(await forwardSession(SERVER, undefined, fetcher)).toEqual(SESSION.data);
    expect(calls).toEqual([{ url: path("session"), body: {}, authorization: undefined }]);
  });

  test("uses the resulting session to claim setup and returns the approved account", async () => {
    const { calls, fetcher } = server(json(pending), json({ data: SESSION.data.user }));
    expect(await forwardSession(SERVER, " setup ", fetcher)).toEqual(SESSION.data);
    expect(calls).toEqual([
      { url: path("session"), body: {}, authorization: undefined },
      { url: path("setup"), body: { setupToken: "setup" }, authorization: "Bearer session-token" },
    ]);
  });

  test("signs out an unused pending session when the server refuses setup", async () => {
    const rejected = json({ error: "Setup is required.", code: "SETUP_REQUIRED" }, 403);
    const { calls, fetcher } = server(json(pending), rejected, new Response(null, { status: 204 }));
    await expect(forwardSession(SERVER, "wrong", fetcher)).rejects.toMatchObject({
      status: 403,
      code: "SETUP_REQUIRED",
    });
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      url: `${SERVER}/api/auth/logout`,
      body: {},
      authorization: "Bearer session-token",
    });
  });
});

describe("password sign-in", () => {
  test("sign-up sends a registration request and record, never the password", async () => {
    const answer = Buffer.concat([POINT, POINT]).toString("base64url");
    const { calls, fetcher } = server(
      json({ data: { registration: "reg-1", registrationResponse: answer, expiresAt: "x" } }),
      json(SESSION, 201)
    );
    const { outcome: session, exportKey } = await register(
      SERVER,
      {
        username: "jane",
        password: PASSWORD,
        displayName: "Jane",
        setupToken: " setup ",
        passwordMinLength: 15,
      },
      fetcher
    );
    expect(session.token).toBe("session-token");
    // The new password's export key, for the vault's password slot; never sent anywhere.
    expect(exportKey).toHaveLength(64);
    expect(sent(calls)).not.toContain(Buffer.from(exportKey).toString("base64url"));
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
      { username: "jane", password: "short", displayName: "Jane", passwordMinLength: 18 },
      fetcher
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).field).toBe("password");
    expect(calls).toHaveLength(0);
  });

  test("sign-in help advertises exactly the deployment's recovery methods", async () => {
    for (const passwordRecovery of [false, true]) {
      for (const administratorPasswordEnrollment of [false, true]) {
        for (const administratorMfaReset of [false, true]) {
          const capabilities = {
            passwordRecovery,
            emailCaptcha: false,
            accessTokenChoice: false,
            administratorPasswordEnrollment,
            administratorMfaReset,
          };
          const { calls, fetcher } = server(
            json({
              data: {
                needsSetup: false,
                endToEndByDefault: false,
                passwordMinLength: 15,
                registration: "off",
                methods: ["password"],
                ...capabilities,
              },
            }),
            json({ error: "Invalid", code: "INVALID_CREDENTIALS" }, 401)
          );
          const setup = await setupStatus(SERVER, fetcher);
          const failure = await signIn(
            SERVER,
            { username: "jane", password: PASSWORD, setup },
            fetcher
          ).catch((error: AuthError) => error);
          if (!(failure instanceof AuthError)) throw new Error("Expected sign-in to fail");
          expect(failure.message).toContain("Wrong username or password.");
          expect(failure.message.includes("by email")).toBe(passwordRecovery);
          expect(failure.message.includes("password setup link")).toBe(
            administratorPasswordEnrollment
          );
          expect(failure.message.includes("two-step sign-in")).toBe(administratorMfaReset);
          expect(failure.message.includes("administrator")).toBe(
            administratorPasswordEnrollment || administratorMfaReset
          );
          expect(calls).toHaveLength(2);
          expect(sent(calls)).not.toContain("administrator");
        }
      }
    }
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
    expect((error as Error).message).toContain("a device you’ve used before");
    expect((error as Error).message).not.toMatch(/administrator|reset your password/i);
    expect(calls[0]?.url).toBe(`${SERVER}/api/auth/opaque/login/start`);
    expect(Object.keys(calls[0]?.body ?? {}).sort()).toEqual(["credentialRequest", "username"]);
    expect(sent(calls)).not.toContain(PASSWORD);
  });

  test("a password change sends both requests at once, and a wrong current password stops on the device", async () => {
    const response = Buffer.alloc(320, 7);
    POINT.copy(response, 0);
    POINT.copy(response, 224);
    const answer = Buffer.concat([POINT, POINT]).toString("base64url");
    const { calls, fetcher } = server(
      json({
        data: {
          change: "change-1",
          credentialResponse: response.toString("base64url"),
          registrationResponse: answer,
          expiresAt: "x",
        },
      })
    );
    const error = await changePassword(
      SERVER,
      "session-token",
      {
        username: "jane",
        current: PASSWORD,
        next: "a new and longer password",
        passwordMinLength: 15,
      },
      fetcher
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).field).toBe("current");
    expect(calls.map((call) => call.url)).toEqual([`${SERVER}/api/auth/opaque/password/start`]);
    expect(Object.keys(calls[0]?.body ?? {}).sort()).toEqual([
      "credentialRequest",
      "registrationRequest",
    ]);
    expect(sent(calls)).not.toContain(PASSWORD);
    expect(sent(calls)).not.toContain("a new and longer password");
  });

  test("a short new password fails before the change starts", async () => {
    const { calls, fetcher } = server();
    const error = await changePassword(
      SERVER,
      "session-token",
      { username: "jane", current: PASSWORD, next: "short", passwordMinLength: 18 },
      fetcher
    ).catch((caught: unknown) => caught);
    expect((error as AuthError).field).toBe("password");
    expect(calls).toHaveLength(0);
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

// The stand-in sign-in always proves the password.
describe("a sign-in made for one server", () => {
  const started = (finish: Record<string, unknown> = {}) =>
    json({ data: { login: "login-1", credentialResponse: "response", expiresAt: "x", ...finish } });
  const known = (device: string) => json({ data: { ...SESSION.data, device } });
  const items = new Map<string, string>();
  const global = globalThis as { localStorage?: unknown };

  beforeEach(() => {
    items.clear();
    FakeWorker.install(standIns().clients);
    global.localStorage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
    };
  });
  afterEach(() => {
    delete global.localStorage;
    FakeWorker.reset();
  });

  test("proves the password for the address it goes to", async () => {
    const { calls, fetcher } = server(started(), json(SESSION));
    await signIn(`${SERVER}/tasks/`, { username: "jane", password: PASSWORD }, fetcher);
    expect(calls[1]?.body.serverProof).toBe(`proof for ${SERVER}`);
    expect(calls[1]?.url).toBe(`${SERVER}/tasks/api/auth/opaque/login/finish`);
  });

  test("a refusal after the proof names the address", async () => {
    const wrong = json({ error: "Wrong.", code: "INVALID_CREDENTIALS" }, 401);
    const { fetcher } = server(started(), wrong);
    const failed = signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);
    await expect(failed).rejects.toThrow(`a sign-in made for ${SERVER}`);
  });

  test("the device token goes along for the same person and server only", async () => {
    const at = async (url: string, username: string) => {
      const { calls, fetcher } = server(started(), known(`${username} at ${url}`));
      await signIn(url, { username, password: PASSWORD }, fetcher);
      return calls[0]?.body.device;
    };
    const other = "https://other.example.com";
    expect(await at(SERVER, "jane")).toBeUndefined();
    expect(await at(`${SERVER}/`, " Jane ")).toBe(`jane at ${SERVER}`);
    expect(await at(SERVER, "sam")).toBeUndefined();
    expect(await at(other, "jane")).toBeUndefined();
    // Signing out keeps it, and it never holds a password.
    await signOut(SERVER, "session-token", server(json({ data: {} })).fetcher);
    expect(await at(SERVER, "sam")).toBe(`sam at ${SERVER}`);
    expect(JSON.stringify([...items])).not.toContain(PASSWORD);
  });

  test("a new password says what it ended", async () => {
    const answer = Buffer.concat([POINT, POINT]).toString("base64url");
    const ended = { passkeysEnded: 2, signInEmail: "jane@example.com", contentNeedsKey: true };
    const start = started({ change: "change-1", registrationResponse: answer });
    const { calls, fetcher } = server(start, json({ data: ended }));
    keepDevice(SERVER, "jane", "known-device");
    const passwords = {
      username: "jane",
      current: PASSWORD,
      next: "a new and longer password",
      passwordMinLength: 15,
    };
    const result = await changePassword(SERVER, "session-token", passwords, fetcher);
    expect(calls[0]?.body.device).toBe("known-device");
    expect(calls[1]?.body.serverProof).toBe(`proof for ${SERVER}`);
    expect(endedNote(result)).toContain("Passkeys no longer sign in");
    expect(endedNote(result)).toContain("jane@example.com can still sign in");
    expect(endedNote({ passkeysEnded: 0, contentNeedsKey: false })).toBe("");
  });

  test("a first factor asks the person to confirm it is them, once", async () => {
    const me = { id: "u1", username: "jane", displayName: "Jane", pending: false };
    const { calls, fetcher } = server(
      json({ error: "Sign in again.", code: "REAUTH_REQUIRED" }, 401),
      json({ data: me }),
      started(),
      new Response(null, { status: 204 }),
      json({ data: { secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/x" } })
    );
    const setup = await confirmed(
      () => confirmPassword(SERVER, "session-token", PASSWORD, fetcher),
      () => beginTotp(SERVER, "session-token", fetcher)
    );
    expect(setup.secret).toBe("JBSWY3DPEHPK3PXP");
    expect(calls[3]?.url).toBe(`${SERVER}/api/auth/opaque/confirm`);
    expect(calls[3]?.body.serverProof).toBe(`proof for ${SERVER}`);
    expect(calls[3]?.authorization).toBe("Bearer session-token");
    expect(sent(calls)).not.toContain(PASSWORD);
  });

  test.each(["change", "remove"] as const)("email %s requests password proof", async (action) => {
    const me = { id: "u1", username: "jane", displayName: "Jane", pending: false };
    const token = "session-token";
    const { calls, fetcher } = server(
      json({ error: "Confirm your password.", code: "REAUTH_REQUIRED" }, 401),
      json({ data: me }),
      started(),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 })
    );
    const emailAction =
      action === "change"
        ? () => mailConfirmation(SERVER, token, " jane@example.com ", fetcher)
        : () => removeEmail(SERVER, token, fetcher);
    await confirmed(() => confirmPassword(SERVER, token, PASSWORD, fetcher), emailAction);
    expect(calls[3]?.url).toBe(`${SERVER}/api/auth/opaque/confirm`);
    expect(calls[3]?.authorization).toBe(`Bearer ${token}`);
    expect(calls[4]?.url).toBe(calls[0]?.url);
    expect(calls[4]?.body).toEqual(calls[0]?.body);
    expect(sent(calls)).not.toContain(PASSWORD);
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
    const outcome = await emailVerify(
      MAIL_SERVER,
      { email: "jane@example.com", code: MAIL_CODE, request: "request-1" },
      fetcher
    );
    expect(isStep(outcome)).toBe(true);
    if (!isStep(outcome)) return;
    expect(outcome.challenge).toBe("challenge-1");
    expect(outcome.factors).toEqual(["totp", "webauthn", "recovery_code"]);
    expect(expired(outcome, Date.parse("2026-12-31T00:00:00Z"))).toBe(false);
    expect(expired(outcome, Date.parse("2027-01-01T00:00:00Z"))).toBe(true);
  });

  test("confirming a new email sends only the code portion", async () => {
    const { calls, fetcher } = server(json({ data: SESSION.data.user }));
    await confirmMailed(MAIL_SERVER, "session-token", MAIL_CODE, fetcher);
    expect(calls[0]?.url).toBe(`${MAIL_SERVER}/api/auth/email/confirm`);
    expect(calls[0]?.body).toEqual({ code: "ABCDEFGH" });
    expect(calls[0]?.authorization).toBe("Bearer session-token");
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
    expect(signedChallenge(browser)).toBe(await bindToServer(SERVER, "Y2hhbGxlbmdl"));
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

/** A server that records method, path, token and body of each call. */
function recorder(...responses: Response[]) {
  const calls: { method: string; path: string; token?: string; body: Record<string, unknown> }[] =
    [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({
      method: init.method ?? "GET",
      path: new URL(url).pathname,
      token: headers.authorization,
      body: init.body ? JSON.parse(String(init.body)) : {},
    });
    return responses.shift() ?? json({ error: "unexpected" }, 500);
  };
  return { calls, fetcher };
}

const STEP_UP = () => json({ error: "Confirm it's you first.", code: "STEP_UP_REQUIRED" }, 401);
const DONE = () => new Response(null, { status: 204 });

describe("managing two-step sign-in", () => {
  test("the status comes from the account, with the factor kinds this app knows", async () => {
    const { calls, fetcher } = recorder(
      json({
        data: {
          id: "u1",
          username: "jane",
          mfa: { factors: ["totp", "push", "recovery_code"], recoveryCodes: 7, required: false },
        },
      })
    );
    const status = await mfaStatus(SERVER, "session-token", fetcher);
    expect(status).toEqual({
      factors: ["totp", "recovery_code"],
      recoveryCodes: 7,
      required: false,
    });
    expect(calls[0]).toMatchObject({
      method: "GET",
      path: "/api/auth/me",
      token: "Bearer session-token",
    });
  });

  test("a server without two-step sign-in has no status, and without keys no key list", async () => {
    const { fetcher } = recorder(
      json({ data: { id: "u1", username: "jane" } }),
      json({ error: "Not found." }, 404)
    );
    expect(await mfaStatus(SERVER, "t", fetcher)).toBeNull();
    expect(await listKeys(SERVER, "t", fetcher)).toBeNull();
  });

  test("keys are listed", async () => {
    const key = { id: "k1", label: "Blue key", createdAt: "2026-12-01T00:00:00Z" };
    const { fetcher } = recorder(json({ items: [{ ...key, transports: ["usb"] }], total: 1 }));
    expect(await listKeys(SERVER, "t", fetcher)).toEqual([key]);
  });

  test("an authenticator app starts and confirms with the session", async () => {
    const { calls, fetcher } = recorder(
      json({ data: { secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/x" } }),
      DONE()
    );
    expect((await beginTotp(SERVER, "t", fetcher)).secret).toBe("JBSWY3DPEHPK3PXP");
    await finishTotp(SERVER, "t", " 123456 ", fetcher);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/auth/mfa/totp/begin",
      "POST /api/auth/mfa/totp/confirm",
    ]);
    expect(calls[1]?.body).toEqual({ code: "123456" });
  });

  test("factor changes send the person's access token choice", async () => {
    const { calls, fetcher } = recorder(DONE(), DONE());
    await finishTotp(SERVER, "t", "123456", fetcher, "keep");
    await removeTotp(SERVER, "t", { code: "654321" }, fetcher, "end");
    expect(calls.map(({ body }) => body)).toEqual([
      { code: "123456", accessTokens: "keep" },
      { code: "654321", accessTokens: "end" },
    ]);
  });

  test("a change needing a step-up steps up with the first code and runs with a second", async () => {
    const { calls, fetcher } = recorder(
      STEP_UP(),
      DONE(),
      json({ data: { codes: ["ABCDE-FGHJK", "KLMNP-QRSTV"] } })
    );
    const asked: boolean[] = [];
    const ask = async (again: boolean): Promise<Proof> => {
      asked.push(again);
      return { code: again ? "222222" : "111111" };
    };
    const codes = await proven(
      SERVER,
      "t",
      ask,
      (proof) => newCodes(SERVER, "t", proof, fetcher),
      fetcher
    );
    expect(codes).toEqual(["ABCDE-FGHJK", "KLMNP-QRSTV"]);
    expect(asked).toEqual([false, true]);
    expect(calls.map((call) => `${call.method} ${call.path} ${JSON.stringify(call.body)}`)).toEqual(
      [
        'POST /api/auth/mfa/recovery-codes {"code":"111111"}',
        'POST /api/auth/mfa/step-up {"code":"111111"}',
        'POST /api/auth/mfa/recovery-codes {"code":"222222"}',
      ]
    );
  });

  test("a recent step-up needs one factor; other failures are not retried", async () => {
    const { calls, fetcher } = recorder(
      DONE(),
      json({ error: "That code did not work.", code: "INVALID_CODE" }, 401)
    );
    const ask = async (): Promise<Proof> => ({ code: "111111" });
    await proven(SERVER, "t", ask, (proof) => removeTotp(SERVER, "t", proof, fetcher), fetcher);
    expect(calls[0]).toMatchObject({ method: "DELETE", path: "/api/auth/mfa/totp" });
    const wrong = proven(
      SERVER,
      "t",
      ask,
      (proof) => removeKey(SERVER, "t", "k 1", proof, fetcher),
      fetcher
    );
    await expect(wrong).rejects.toMatchObject({ code: "INVALID_CODE" });
    expect(calls[1]).toMatchObject({ method: "DELETE", path: "/api/auth/mfa/webauthn/k%201" });
    expect(calls).toHaveLength(2);
  });

  test("an old sign-in is refused as such and asks for nothing", async () => {
    const { fetcher } = recorder(json({ error: "Sign in again.", code: "REAUTH_REQUIRED" }, 401));
    let asked = false;
    const ask = async (): Promise<Proof> => {
      asked = true;
      return { code: "1" };
    };
    await expect(
      stepped(SERVER, "t", ask, () => beginTotp(SERVER, "t", fetcher), fetcher)
    ).rejects.toMatchObject({
      code: "REAUTH_REQUIRED",
    });
    expect(asked).toBe(false);
  });

  test("a security key registers after a step-up with the browser's credential", async () => {
    const browser = fakeBrowser(new FakeKey("green", false));
    try {
      const creation = {
        rp: { id: "tasks.example.com", name: "Taskies" },
        user: { id: "dXNlcg", name: "jane", displayName: "Jane" },
        challenge: "Y2hhbGxlbmdl",
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        timeout: 60000,
        excludeCredentials: [],
        authenticatorSelection: {
          residentKey: "preferred",
          requireResidentKey: false,
          userVerification: "preferred",
        },
        attestation: "none",
        extensions: { credProps: true },
      };
      const { calls, fetcher } = recorder(
        STEP_UP(),
        DONE(),
        json({ data: creation }),
        json({ data: { id: "k1", label: "Green" } }, 201)
      );
      const ask = async (): Promise<Proof> => ({ code: "111111" });
      const options = await stepped(
        SERVER,
        "t",
        ask,
        () => keyCreation(SERVER, "t", fetcher),
        fetcher
      );
      await addKey(SERVER, "t", await registerKey(options), " Green ", fetcher);
      expect(calls.map((call) => call.path)).toEqual([
        "/api/auth/mfa/webauthn/register/begin",
        "/api/auth/mfa/step-up",
        "/api/auth/mfa/webauthn/register/begin",
        "/api/auth/mfa/webauthn/register/finish",
      ]);
      const finish = calls[3]?.body as { label: string; credential: Record<string, unknown> };
      expect(finish.label).toBe("Green");
      expect(finish.credential).toMatchObject({
        id: new FakeKey("green", false).id,
        type: "public-key",
        response: { transports: ["usb"] },
        clientExtensionResults: {},
      });
      expect(JSON.stringify(finish)).not.toContain("prf");
      expect(browser.calls[0]?.kind).toBe("create");
    } finally {
      browser.restore();
    }
  });
});

// A sign-in under the server's previous OPAQUE setup (rsauth ADR-017): the finish carries a rekey
// grant, and the same worker registers the password again under the current setup. The stand-in
// sign-in always proves the password; the registration is rsauth's real client.
describe("rekey after a password sign-in", () => {
  const ANSWER = Buffer.concat([POINT, POINT]).toString("base64url");
  const started = () =>
    json({
      data: { login: "login-1", credentialResponse: "credential-response", expiresAt: "x" },
    });
  const rekeyed = () =>
    json({ data: { registration: "rekey-1", registrationResponse: ANSWER, expiresAt: "x" } });
  const moved = () => new Response(null, { status: 204 });
  const granted = (rekey: string) => json({ data: { ...SESSION.data, rekey } });
  const urls = (calls: { url: string }[]) => calls.map((call) => call.url.replace(SERVER, ""));

  afterEach(() => {
    FakeWorker.reset();
  });

  test("registers the same password again right away and returns the new export key", async () => {
    const { passwords, clients } = standIns();
    FakeWorker.install(clients);
    const { calls, fetcher } = server(started(), granted("grant-1"), rekeyed(), moved());
    const signed = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);

    expect(urls(calls)).toEqual([
      "/api/auth/opaque/login/start",
      "/api/auth/opaque/login/finish",
      "/api/auth/opaque/rekey/start",
      "/api/auth/opaque/rekey/finish",
    ]);
    expect(Object.keys(calls[2]?.body ?? {}).sort()).toEqual(["registrationRequest", "rekey"]);
    expect(calls[2]?.body.rekey).toBe("grant-1");
    expect(calls[2]?.authorization).toBe("Bearer session-token");
    expect(calls[3]?.body).toMatchObject({ registration: "rekey-1" });
    expect(calls[3]?.body.registrationRecord).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(calls[3]?.authorization).toBe("Bearer session-token");
    // The password was typed once and stays on the device; the worker ends with the move.
    expect(passwords).toEqual([PASSWORD, PASSWORD]);
    expect(sent(calls)).not.toContain(PASSWORD);
    expect(FakeWorker.all[0]?.terminated).toBe(true);
    expect(FakeWorker.all[0]?.commands.map((command) => command.type)).toEqual([
      "start",
      "finish",
      "rekey",
      "finish",
    ]);
    // Both export keys come back for the password slot; neither was sent.
    expect(signed.exportKey).toEqual(new Uint8Array(64).fill(1));
    expect(signed.next).toHaveLength(64);
    expect(signed.next).not.toEqual(signed.exportKey);
    expect(sent(calls)).not.toContain(Buffer.from(signed.next ?? []).toString("base64url"));
  });

  test("a failed rekey does not block the sign-in", async () => {
    FakeWorker.install(standIns().clients);
    const refused = json(
      { error: "Invalid rekey.", code: "VALIDATION_ERROR", field: "rekey" },
      400
    );
    const { calls, fetcher } = server(started(), granted("grant-1"), refused);
    const signed = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);
    expect(isStep(signed.outcome)).toBe(false);
    expect(signed.outcome).toMatchObject({ token: "session-token" });
    expect(signed.exportKey).toHaveLength(64);
    expect(signed.next).toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(FakeWorker.all[0]?.terminated).toBe(true);

    // The server unreachable for the finish: the same.
    FakeWorker.install(standIns().clients);
    const down = server(started(), granted("grant-2"), rekeyed(), json({ error: "down" }, 500));
    const again = await signIn(SERVER, { username: "jane", password: PASSWORD }, down.fetcher);
    expect(again.outcome).toMatchObject({ token: "session-token" });
    expect(again.next).toBeUndefined();
    expect(FakeWorker.all[1]?.terminated).toBe(true);
  });

  test("a sign-in without a grant ends the worker at once", async () => {
    FakeWorker.install(standIns().clients);
    const { calls, fetcher } = server(started(), json(SESSION));
    const signed = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);
    expect(signed.next).toBeUndefined();
    expect(signed.rekey).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(FakeWorker.all[0]?.terminated).toBe(true);
  });

  test("after a second step, the rekey runs with the step's session", async () => {
    FakeWorker.install(standIns().clients);
    const step = {
      data: {
        status: "mfa_required",
        challenge: "challenge-1",
        factors: ["totp"],
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        rekey: "grant-3",
      },
    };
    const { calls, fetcher } = server(started(), json(step, 202), rekeyed(), moved());
    const signed = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);
    expect(isStep(signed.outcome)).toBe(true);
    expect(signed.next).toBeUndefined();
    expect(calls).toHaveLength(2);
    // The worker waits with the password until the step finishes.
    expect(FakeWorker.all[0]?.terminated).toBe(false);

    const next = await signed.rekey?.run("step-session");
    expect(next).toHaveLength(64);
    expect(calls[2]?.body.rekey).toBe("grant-3");
    expect(calls[2]?.authorization).toBe("Bearer step-session");
    expect(FakeWorker.all[0]?.terminated).toBe(true);
    expect(await signed.rekey?.run("step-session")).toBeUndefined();
    expect(calls).toHaveLength(4);
  });

  test("a second step given up ends the worker without a rekey", async () => {
    FakeWorker.install(standIns().clients);
    const step = {
      data: {
        status: "mfa_required",
        challenge: "challenge-1",
        factors: ["totp"],
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        rekey: "grant-4",
      },
    };
    const { calls, fetcher } = server(started(), json(step, 202));
    const signed = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);
    signed.rekey?.drop();
    expect(FakeWorker.all[0]?.terminated).toBe(true);
    expect(await signed.rekey?.run("step-session")).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  const waiting = (rekey: string, expiresAt: string) => ({
    data: {
      status: "mfa_required",
      challenge: "challenge-1",
      factors: ["totp"],
      expiresAt,
      rekey,
    },
  });

  test("giving up while the rekey runs does not close it", async () => {
    FakeWorker.install(standIns().clients);
    const step = waiting("grant-5", new Date(Date.now() + 300_000).toISOString());
    const { calls, fetcher } = server(started(), json(step, 202), rekeyed(), moved());
    const signed = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);
    const running = signed.rekey?.run("step-session");
    // "Start over" while the move is under way.
    signed.rekey?.drop();
    const next = await running;
    expect(next).toHaveLength(64);
    expect(calls).toHaveLength(4);
    expect(FakeWorker.all[0]?.terminated).toBe(true);
  });

  test("the worker holds the password for ten minutes at most", async () => {
    FakeWorker.install(standIns().clients);
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      return real(handler, delay);
    }) as typeof setTimeout;
    try {
      const far = waiting("grant-6", new Date(Date.now() + 3_600_000).toISOString());
      const { fetcher } = server(started(), json(far, 202));
      const signed = await signIn(SERVER, { username: "jane", password: PASSWORD }, fetcher);
      expect(delays).toEqual([REKEY_WAIT_MS]);
      expect(REKEY_WAIT_MS).toBe(600_000);
      signed.rekey?.drop();
      expect(FakeWorker.all[0]?.terminated).toBe(true);

      // A step that expires sooner keeps the server's time.
      FakeWorker.install(standIns().clients);
      delays.length = 0;
      const soon = waiting("grant-7", new Date(Date.now() + 60_000).toISOString());
      const next = server(started(), json(soon, 202));
      const near = await signIn(SERVER, { username: "jane", password: PASSWORD }, next.fetcher);
      expect(delays).toHaveLength(1);
      expect(delays[0]).toBeLessThanOrEqual(60_000);
      near.rekey?.drop();
    } finally {
      globalThis.setTimeout = real;
    }
  });
});

describe("password key", () => {
  afterEach(() => {
    FakeWorker.reset();
  });

  test("zeroes the export keys when the sign-out throws", async () => {
    FakeWorker.install(standIns().clients);
    const user = { id: "u1", username: "jane", displayName: "Jane", pending: false };
    const { fetcher } = server(
      json({ data: user }),
      json({
        data: { login: "login-1", credentialResponse: "credential-response", expiresAt: "x" },
      }),
      json(SESSION),
      json({ error: "down" }, 500),
      json({ error: "down" }, 500)
    );
    // The sign-out only throws when its own log line does.
    const sink = globalThis.console;
    const warn = sink.warn;
    sink.warn = () => {
      throw new Error("log failed");
    };
    const zeroed: Uint8Array[] = [];
    const fill = Uint8Array.prototype.fill;
    Uint8Array.prototype.fill = function (this: Uint8Array, ...args: [number]) {
      if (args[0] === 0) zeroed.push(this);
      return fill.apply(this, args);
    };
    try {
      await expect(passwordKey(SERVER, "token", PASSWORD, fetcher)).rejects.toThrow("log failed");
    } finally {
      sink.warn = warn;
      Uint8Array.prototype.fill = fill;
    }
    expect(zeroed.some((key) => key.length === 64)).toBe(true);
  });
});
