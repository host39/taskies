// Passkey sign-in (rsauth ADR-015): the ceremony from begin to finish, with the button and the
// username field's autofill, its refusals, and registering a key that signs in on its own.

import { bindToServer } from "@rsauth/contracts";
import { afterEach, describe, expect, test } from "@rstest/core";
import { type FakeBrowser, FakeKey, fakeBrowser, signedChallenge } from "@test/authenticator";
import {
  type AuthError,
  addPasskey,
  listKeys,
  offersPasskeys,
  passkeyCreation,
  type Setup,
} from "@web/sync/auth";
import { passkeySignIn } from "@web/sync/passkey";
import { autofillSupported, registerKey } from "@web/sync/webauthn";

const SERVER = "https://tasks.example.com";
const CHALLENGE = "Y2hhbGxlbmdl";
const NOW = Date.parse("2027-01-01T00:00:00Z");

const SESSION = {
  data: {
    token: "session-token",
    expiresAt: "2027-01-01T00:00:00Z",
    user: { id: "u1", username: "jane", displayName: "Jane", pending: false },
  },
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** The answer to `POST /auth/passkey/begin`, ending at `expiresAt`. */
function begun(token: string, expiresAt = "2027-01-01T00:05:00Z") {
  return json({
    data: {
      token,
      expiresAt,
      options: {
        challenge: CHALLENGE,
        timeout: 300000,
        rpId: "tasks.example.com",
        allowCredentials: [],
        userVerification: "required",
      },
    },
  });
}

/** A server that answers each call with the next response, recording what it was sent. */
function server(...responses: Response[]) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push({
      path: url.replace(SERVER, ""),
      body: init.body ? JSON.parse(String(init.body)) : {},
    });
    return responses.shift() ?? json({ error: "unexpected" }, 500);
  };
  return { calls, fetcher };
}

let browser: FakeBrowser | undefined;
afterEach(() => {
  browser?.restore();
  browser = undefined;
  delete (globalThis as { isTauri?: boolean }).isTauri;
});

describe("passkey sign-in", () => {
  test("the server's methods say whether it offers passkeys", () => {
    const setup: Setup = {
      needsSetup: false,
      accessTokenChoice: false,
      emailCaptcha: false,
      endToEndByDefault: false,
      passwordMinLength: 15,
      registration: "off",
      passwordRecovery: false,
      administratorPasswordEnrollment: false,
      administratorMfaReset: false,
      methods: ["password", "passkey"],
    };
    expect(offersPasskeys(setup)).toBe(true);
    expect(offersPasskeys({ ...setup, methods: ["password"] })).toBe(false);
    expect(offersPasskeys(null)).toBe(false);
  });

  test("a passkey answers the ceremony and its assertion goes back without PRF results", async () => {
    // A key with PRF: the browser reports its results, which never leave the device.
    browser = fakeBrowser(new FakeKey("blue"));
    const { calls, fetcher } = server(begun("ceremony-1"), json(SESSION));
    const session = await passkeySignIn(SERVER, {}, fetcher);
    expect(session.token).toBe("session-token");
    expect(calls.map((call) => call.path)).toEqual([
      "/api/auth/passkey/begin",
      "/api/auth/passkey/finish",
    ]);
    expect(calls[0]?.body).toEqual({});
    expect(calls[1]?.body).toMatchObject({
      token: "ceremony-1",
      credential: { id: browser.key.id, type: "public-key", clientExtensionResults: {} },
    });
    expect(JSON.stringify(calls[1]?.body)).not.toContain("prf");
    expect(browser.calls[0]?.mediation).toBeUndefined();
    expect(browser.calls[0]?.options).toMatchObject({ allowCredentials: [] });
    // The key signs a challenge made for this server.
    expect(signedChallenge(browser)).toBe(await bindToServer(SERVER, CHALLENGE));
  });

  test("the autofill asks conditionally and stops when the page aborts it", async () => {
    browser = fakeBrowser(new FakeKey("blue"), { conditional: true });
    browser.hold = true;
    expect(await autofillSupported()).toBe(true);
    const { calls, fetcher } = server(begun("ceremony-1"));
    const controller = new AbortController();
    const waiting = passkeySignIn(
      SERVER,
      { mediation: "conditional", signal: controller.signal },
      fetcher,
      () => NOW
    ).catch((caught: unknown) => caught);
    try {
      await expect.poll(() => browser?.calls[0]?.mediation).toBe("conditional");
    } finally {
      controller.abort();
      await waiting;
    }
    await expect(waiting).resolves.toMatchObject({ name: "Cancelled" });
    expect(calls.map((call) => call.path)).toEqual(["/api/auth/passkey/begin"]);
  });

  test("the autofill starts a new ceremony before the old one ends", async () => {
    browser = fakeBrowser(new FakeKey("blue"), { conditional: true });
    browser.hold = true;
    // The first ceremony is already within its last 30 seconds; the second has 5 minutes.
    const { calls, fetcher } = server(
      begun("ceremony-1", "2027-01-01T00:00:10Z"),
      begun("ceremony-2", "2027-01-01T00:05:00Z")
    );
    const controller = new AbortController();
    const waiting = passkeySignIn(
      SERVER,
      { mediation: "conditional", signal: controller.signal },
      fetcher,
      () => NOW
    ).catch((caught: unknown) => caught);
    try {
      await expect
        .poll(() => calls.map((call) => call.path))
        .toEqual(["/api/auth/passkey/begin", "/api/auth/passkey/begin"]);
    } finally {
      controller.abort();
      await waiting;
    }
    await expect(waiting).resolves.toMatchObject({ name: "Cancelled" });
  });

  test("a refused passkey and a rate limit show the server's answer", async () => {
    browser = fakeBrowser(new FakeKey("blue", false));
    const rejected = server(
      begun("ceremony-1"),
      json(
        {
          error: "This passkey was not accepted. Try again, or sign in another way.",
          code: "PASSKEY_REJECTED",
        },
        401
      )
    );
    const error = (await passkeySignIn(SERVER, {}, rejected.fetcher).catch(
      (caught: unknown) => caught
    )) as AuthError;
    expect(error.code).toBe("PASSKEY_REJECTED");
    expect(error.message).toContain("not accepted");

    const limited = server(
      json({ error: "Too many attempts.", code: "RATE_LIMITED" }, 429, { "retry-after": "60" })
    );
    const slow = (await passkeySignIn(SERVER, {}, limited.fetcher).catch(
      (caught: unknown) => caught
    )) as AuthError;
    expect(slow.code).toBe("RATE_LIMITED");
    expect(slow.wait).toBe(60);
    expect(browser.calls).toHaveLength(1);
  });

  test("a cancelled passkey says so and sends nothing more", async () => {
    browser = fakeBrowser(new FakeKey("blue", false));
    browser.fail = "NotAllowedError";
    const { calls, fetcher } = server(begun("ceremony-1"));
    const error = await passkeySignIn(SERVER, {}, fetcher).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("Cancelled");
    expect(calls).toHaveLength(1);
  });

  test("autofill needs a browser that offers it; the Tauri apps have none", async () => {
    expect(await autofillSupported()).toBe(false);
    browser = fakeBrowser(new FakeKey("blue"));
    expect(await autofillSupported()).toBe(false);
    browser.restore();
    browser = fakeBrowser(new FakeKey("blue"), { conditional: false });
    expect(await autofillSupported()).toBe(false);
    browser.restore();
    browser = fakeBrowser(new FakeKey("blue"), { conditional: true });
    (globalThis as { isTauri?: boolean }).isTauri = true;
    expect(await autofillSupported()).toBe(false);
  });
});

describe("registering a sign-in passkey", () => {
  test("both register calls carry the passkey flag, and listed keys say which sign in", async () => {
    browser = fakeBrowser(new FakeKey("green", false));
    const creation = {
      rp: { id: "tasks.example.com", name: "Taskies" },
      user: { id: "aGFuZGxl", name: "jane", displayName: "Jane" },
      challenge: "Y2hhbGxlbmdl",
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      timeout: 60000,
      excludeCredentials: [],
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      attestation: "none",
      extensions: { credProps: true },
    };
    const listed = {
      items: [
        { id: "k1", label: "Passkey", createdAt: "2026-12-01T00:00:00Z", signIn: true },
        { id: "k2", label: "Blue key", createdAt: "2026-12-01T00:00:00Z", signIn: false },
      ],
    };
    const { calls, fetcher } = server(
      json({ data: creation }),
      json({ data: { id: "k1", label: "Passkey" } }, 201),
      json(listed)
    );
    const options = await passkeyCreation(SERVER, "t", fetcher);
    await addPasskey(SERVER, "t", await registerKey(options), "", fetcher);
    expect(calls[0]).toEqual({
      path: "/api/auth/mfa/webauthn/register/begin",
      body: { passkey: true },
    });
    expect(calls[1]?.path).toBe("/api/auth/mfa/webauthn/register/finish");
    expect(calls[1]?.body).toMatchObject({ passkey: true });
    expect(calls[1]?.body.label).toBeUndefined();
    const keys = await listKeys(SERVER, "t", fetcher);
    expect(keys?.map((key) => key.signIn)).toEqual([true, false]);
  });
});
