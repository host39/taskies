// OpenID Connect sign-in in the browser, against a mocked provider and Taskies server.

import { bindToServer } from "@rsauth/contracts";
import { describe, expect, test } from "@rstest/core";
import {
  FLOW_KEY,
  finishOidc,
  OidcError,
  providerConflict,
  startOidc,
  webRedirect,
} from "@web/sync/oidc";

const ISSUER = "https://auth.example.com";
const SERVER = "https://tasks.example.com";
const ORIGIN = "https://app.example.com";
const PROVIDER = { name: "Authelia", issuer: ISSUER, clientId: "taskies" };

const DISCOVERY = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/api/oidc/authorization`,
  token_endpoint: `${ISSUER}/api/oidc/token`,
  jwks_uri: `${ISSUER}/jwks.json`,
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
};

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

type Call = { url: string; init: RequestInit };

/** A fetch that answers each call with the next response, and records the calls. */
function network(...responses: Response[]) {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    return next;
  };
  return { calls, fetcher };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** An ID token the client checks the claims of; the server checks its signature. */
function idToken(nonce: string): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: ISSUER, aud: "taskies", sub: "sub-jane", iat: now, exp: now + 300, nonce };
  return `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url(claims)}.c2lnbmF0dXJl`;
}

const SESSION = {
  data: {
    token: "session-token",
    expiresAt: "2027-01-01T00:00:00Z",
    user: { id: "u1", username: "jane", displayName: "Jane", pending: false },
  },
};

async function started(storage = new MapStore(), redirectUri = webRedirect(ORIGIN)) {
  const discovery = network(json(DISCOVERY));
  const url = await startOidc(
    SERVER,
    PROVIDER,
    { kind: "add", name: "Work" },
    { storage, redirectUri, fetcher: discovery.fetcher, setupToken: " setup-1234567890 " }
  );
  const flow = JSON.parse(storage.getItem(FLOW_KEY) ?? "null");
  return { storage, url, flow, discovery };
}

test("refuses a provider shared with a different configured server before navigation", async () => {
  const connected = "https://work.example";
  const setup = {
    data: {
      needsSetup: false,
      accessTokenChoice: false,
      emailCaptcha: false,
      endToEndByDefault: false,
      administratorMfaReset: false,
      administratorPasswordEnrollment: false,
      passwordMinLength: 15,
      registration: "off",
      methods: ["oidc"],
      passwordRecovery: false,
      oidc: PROVIDER,
    },
  };
  const existing = network(json(setup));
  await expect(
    providerConflict(SERVER, PROVIDER, [SERVER, connected], existing.fetcher)
  ).resolves.toBe("work.example");
  expect(existing.calls).toHaveLength(1);
  expect(existing.calls[0]?.url).toMatch(/^https:\/\/work\.example\//);
  const different = network(json(setup));
  await expect(
    providerConflict(
      SERVER,
      { ...PROVIDER, clientId: "personal-tasks" },
      [connected],
      different.fetcher
    )
  ).resolves.toBeUndefined();
});

test("rejects non-HTTPS provider pages except on this device", async () => {
  const redirectUri = webRedirect(ORIGIN);
  const intent = { kind: "add", name: "Work" } as const;
  const storage = new MapStore();
  const invalidIssuer = network();
  await expect(
    startOidc(SERVER, { ...PROVIDER, issuer: "http://auth.example.com" }, intent, {
      storage,
      redirectUri,
      fetcher: invalidIssuer.fetcher,
    })
  ).rejects.toThrow("provider address must use HTTPS");
  expect(invalidIssuer.calls).toHaveLength(0);

  const invalidPage = network(
    json({ ...DISCOVERY, authorization_endpoint: "http://auth.example.com/login" })
  );
  await expect(
    startOidc(SERVER, PROVIDER, intent, { storage, redirectUri, fetcher: invalidPage.fetcher })
  ).rejects.toThrow("does not offer sign-in");
  expect(storage.getItem(FLOW_KEY)).toBeNull();

  const issuer = "http://127.0.0.1:8081";
  const local = network(
    json({
      ...DISCOVERY,
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
    })
  );
  const target = await startOidc(SERVER, { ...PROVIDER, issuer }, intent, {
    storage,
    redirectUri,
    fetcher: local.fetcher,
  });
  expect(target.origin).toBe(issuer);
});

describe("startOidc", () => {
  test("sends the browser to the provider with PKCE S256, state and nonce", async () => {
    const { url, flow, discovery } = await started();
    expect(discovery.calls[0]?.url).toBe(`${ISSUER}/.well-known/openid-configuration`);
    expect(url.origin + url.pathname).toBe(DISCOVERY.authorization_endpoint);
    const query = url.searchParams;
    expect(query.get("response_type")).toBe("code");
    expect(query.get("client_id")).toBe("taskies");
    expect(query.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(query.get("scope")).toBe("openid profile email");
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("state")).toBe(flow.state);
    // The provider signs the nonce for this server only; the raw one stays here until the end.
    expect(query.get("nonce")).toBe(await bindToServer(SERVER, flow.nonce));
    // The challenge is the SHA-256 of the verifier, which never leaves the tab.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(flow.verifier));
    expect(query.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));
    expect(url.toString()).not.toContain(flow.verifier);
    expect(flow.state).not.toBe(flow.nonce);
    expect(flow.setupToken).toBe("setup-1234567890");
    expect(flow.server).toBe(SERVER);
  });

  test("refuses a discovery document of another issuer", async () => {
    const discovery = network(json({ ...DISCOVERY, issuer: "https://evil.example.com" }));
    const storage = new MapStore();
    await expect(
      startOidc(
        SERVER,
        PROVIDER,
        { kind: "add", name: "" },
        {
          storage,
          redirectUri: webRedirect(ORIGIN),
          fetcher: discovery.fetcher,
        }
      )
    ).rejects.toThrow(OidcError);
    expect(storage.items.size).toBe(0);
  });
});

describe("finishOidc", () => {
  test("redeems the code with the verifier and sends the ID token with the nonce", async () => {
    const { storage, flow } = await started();
    const callback = new URL(`${ORIGIN}/auth/callback?code=abc&state=${flow.state}`);
    const tokens = {
      access_token: "access",
      token_type: "Bearer",
      expires_in: 300,
      id_token: idToken(await bindToServer(SERVER, flow.nonce)),
    };
    const { calls, fetcher } = network(json(tokens), json(SESSION));
    const result = await finishOidc(callback, { storage, fetcher });

    expect(calls[0]?.url).toBe(DISCOVERY.token_endpoint);
    const form = new URLSearchParams(String(calls[0]?.init.body));
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("abc");
    expect(form.get("code_verifier")).toBe(flow.verifier);
    expect(form.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(form.get("client_id")).toBe("taskies");

    expect(calls[1]?.url).toBe(`${SERVER}/api/auth/oidc/session`);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      idToken: tokens.id_token,
      nonce: flow.nonce,
    });
    expect(result.session.token).toBe("session-token");
    expect(result.intent).toEqual({ kind: "add", name: "Work" });
    expect(result.setupToken).toBe("setup-1234567890");
    expect(storage.items.has(FLOW_KEY)).toBe(false);
  });

  test("sends the code back with the redirect URI the app started with", async () => {
    const loopback = "http://127.0.0.1:49152/callback";
    const { storage, flow, url } = await started(new MapStore(), loopback);
    expect(url.searchParams.get("redirect_uri")).toBe(loopback);
    const callback = new URL(`${loopback}?code=abc&state=${flow.state}`);
    const tokens = {
      access_token: "a",
      token_type: "Bearer",
      id_token: idToken(await bindToServer(SERVER, flow.nonce)),
    };
    const { calls, fetcher } = network(json(tokens), json(SESSION));
    await finishOidc(callback, { storage, fetcher });
    const form = new URLSearchParams(String(calls[0]?.init.body));
    expect(form.get("redirect_uri")).toBe(loopback);
  });

  test("refuses a callback whose state does not match, and forgets the flow", async () => {
    const { storage } = await started();
    const { calls, fetcher } = network();
    const callback = new URL(`${ORIGIN}/auth/callback?code=abc&state=forged`);
    await expect(finishOidc(callback, { storage, fetcher })).rejects.toThrow(
      "Unexpected sign-in response"
    );
    expect(calls).toHaveLength(0);
    expect(storage.items.has(FLOW_KEY)).toBe(false);
  });

  test("shows an error answer from the provider", async () => {
    const { storage, flow } = await started();
    const { calls, fetcher } = network();
    const callback = new URL(
      `${ORIGIN}/auth/callback?error=access_denied&error_description=No&state=${flow.state}`
    );
    await expect(finishOidc(callback, { storage, fetcher })).rejects.toThrow(
      "cancelled or refused"
    );
    expect(calls).toHaveLength(0);
  });

  test("refuses an ID token with another nonce before the server sees it", async () => {
    const other = await bindToServer("https://other.example.com", "nonce");
    for (const nonce of ["other", other]) {
      const { storage, flow } = await started();
      const callback = new URL(`${ORIGIN}/auth/callback?code=abc&state=${flow.state}`);
      const tokens = { access_token: "a", token_type: "Bearer", id_token: idToken(nonce) };
      const { calls, fetcher } = network(json(tokens));
      await expect(finishOidc(callback, { storage, fetcher })).rejects.toThrow(OidcError);
      expect(calls).toHaveLength(1);
    }
  });

  test("passes the server's refusal on", async () => {
    const { storage, flow } = await started();
    const callback = new URL(`${ORIGIN}/auth/callback?code=abc&state=${flow.state}`);
    const tokens = {
      access_token: "a",
      token_type: "Bearer",
      id_token: idToken(await bindToServer(SERVER, flow.nonce)),
    };
    const refused = json({ error: "Your account is disabled.", code: "FORBIDDEN" }, 403);
    const { fetcher } = network(json(tokens), refused);
    await expect(finishOidc(callback, { storage, fetcher })).rejects.toThrow(
      "Your account is disabled."
    );
  });

  test("refuses a callback without a flow or after it expired", async () => {
    const callback = new URL(`${ORIGIN}/auth/callback?code=abc&state=x`);
    await expect(finishOidc(callback, { storage: new MapStore() })).rejects.toThrow(
      "not started here"
    );
    const { storage, flow } = await started();
    const late = new URL(`${ORIGIN}/auth/callback?code=abc&state=${flow.state}`);
    const now = () => flow.startedAt + 16 * 60 * 1000;
    await expect(finishOidc(late, { storage, now })).rejects.toThrow("took too long");
  });
});
