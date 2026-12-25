// OpenID Connect sign-in to a Taskies server (rsauth's `oidc` method, `docs/env.md`): the browser
// runs the authorization code flow with PKCE (S256) at the provider the server names, then trades
// the ID token once for a Taskies session. `oauth4webapi` checks the discovery document's issuer,
// the `state`, the provider's error answers, and the token response (ID token `iss`, `aud`,
// `exp` and `nonce`); the server checks the ID token's signature and the nonce again. The provider
// gets the nonce bound to the server, so the ID token works at that server only.
//
// The flow's secrets (`state`, `nonce`, PKCE verifier) and the setup token of a first run stay in
// this tab's sessionStorage (the apps': localStorage, `flowStore`) until the callback, which removes
// them before anything else. The apps send the provider to another redirect URI and bring its
// answer back to the same callback route (`@web/sync/return`).

import { isNative } from "@web/native";
import { oidcSession, type Provider, type SignIn } from "@web/sync/auth";
import { bindToServer } from "@web/sync/bind";
import { browserStore, type Intent, intentSchema, type KeyStore, recall } from "@web/sync/signin";
import type { Fetch } from "@web/sync/types";
import * as oauth from "oauth4webapi";
import { z } from "zod";

/** The sessionStorage key of a flow in progress. */
export const FLOW_KEY = "taskies.oidc-flow";

/** The web app's callback route, registered as the redirect URI at the provider; the apps finish there too. */
export const CALLBACK_PATH = "/auth/callback";

/** How long a flow may take at the provider, in milliseconds. */
const FLOW_TTL = 15 * 60 * 1000;

const flowSchema = z.object({
  server: z.string(),
  issuer: z.string(),
  clientId: z.string(),
  /** The redirect URI sent to the provider, sent again with the code. */
  redirectUri: z.string(),
  /** The provider's validated discovery document. */
  metadata: z.record(z.string(), z.unknown()),
  state: z.string().min(1),
  nonce: z.string().min(1),
  verifier: z.string().min(43),
  intent: intentSchema,
  setupToken: z.string().optional(),
  startedAt: z.number(),
});

type Flow = z.output<typeof flowSchema>;

export type OidcOptions = {
  storage: KeyStore;
  fetcher?: Fetch;
  now?: () => number;
};

/** A failed OpenID Connect sign-in, with what the screen shows. */
export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcError";
  }
}

function fetchOptions(fetcher?: Fetch) {
  return fetcher ? { [oauth.customFetch]: fetcher as typeof fetch } : {};
}

/** The web app's redirect URI on `origin`: `<origin>/auth/callback`. */
export function webRedirect(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${CALLBACK_PATH}`;
}

/** Where a flow waits for its callback: the tab's sessionStorage, or localStorage in the apps, which may be closed while the person is at the provider. */
export function flowStore(): KeyStore | null {
  return browserStore(isNative() ? "local" : "session");
}

/**
 * Starts signing in at `provider` for the Taskies server `server`: reads the provider's discovery
 * document, keeps a fresh `state`, `nonce` and PKCE verifier in `storage`, and returns the
 * authorization URL to send the browser to, which comes back to `options.redirectUri`.
 */
export async function startOidc(
  server: string,
  provider: Provider,
  intent: Intent,
  options: OidcOptions & { redirectUri: string; setupToken?: string }
): Promise<URL> {
  const issuer = new URL(provider.issuer);
  let metadata: oauth.AuthorizationServer;
  try {
    const response = await oauth.discoveryRequest(issuer, {
      algorithm: "oidc",
      ...fetchOptions(options.fetcher),
    });
    metadata = await oauth.processDiscoveryResponse(issuer, response);
  } catch {
    throw new OidcError(`${provider.name} cannot be reached. Try again later.`);
  }
  if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
    throw new OidcError(`${provider.name} does not offer sign-in for apps like this one.`);
  }
  const flow: Flow = {
    server,
    issuer: provider.issuer,
    clientId: provider.clientId,
    redirectUri: options.redirectUri,
    metadata: { ...metadata },
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    verifier: oauth.generateRandomCodeVerifier(),
    intent,
    setupToken: options.setupToken?.trim() || undefined,
    startedAt: (options.now ?? Date.now)(),
  };
  options.storage.setItem(FLOW_KEY, JSON.stringify(flow));
  const url = new URL(metadata.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: provider.clientId,
    redirect_uri: flow.redirectUri,
    scope: "openid profile email",
    state: flow.state,
    nonce: await bindToServer(server, flow.nonce),
    code_challenge: await oauth.calculatePKCECodeChallenge(flow.verifier),
    code_challenge_method: "S256",
  }).toString();
  return url;
}

export type OidcResult = {
  server: string;
  intent: Intent;
  session: SignIn;
  setupToken?: string;
};

/**
 * Finishes the flow on the callback URL `current`: removes the flow from storage, checks the
 * `state` and the provider's answer, redeems the code with the PKCE verifier, and exchanges the
 * ID token (with the nonce the flow sent) for a Taskies session.
 */
export async function finishOidc(current: URL, options: OidcOptions): Promise<OidcResult> {
  const flow = recall(options.storage, FLOW_KEY, flowSchema);
  options.storage.removeItem(FLOW_KEY);
  const now = (options.now ?? Date.now)();
  if (!flow || now - flow.startedAt > FLOW_TTL || now < flow.startedAt) {
    throw new OidcError("This sign-in was not started here or took too long. Start it again.");
  }
  const metadata = flow.metadata as unknown as oauth.AuthorizationServer;
  const client: oauth.Client = { client_id: flow.clientId };
  let params: URLSearchParams;
  try {
    params = oauth.validateAuthResponse(metadata, client, current, flow.state);
  } catch (error) {
    if (error instanceof oauth.AuthorizationResponseError) {
      throw new OidcError(
        error.error === "access_denied"
          ? "Sign-in was cancelled or refused at the provider."
          : `The provider refused the sign-in (${error.error}).`
      );
    }
    throw new OidcError("Unexpected sign-in response. Start again.");
  }
  let idToken: string | undefined;
  try {
    const response = await oauth.authorizationCodeGrantRequest(
      metadata,
      client,
      oauth.None(),
      params,
      flow.redirectUri,
      flow.verifier,
      fetchOptions(options.fetcher)
    );
    const tokens = await oauth.processAuthorizationCodeResponse(metadata, client, response, {
      expectedNonce: await bindToServer(flow.server, flow.nonce),
      requireIdToken: true,
    });
    idToken = tokens.id_token;
  } catch {
    throw new OidcError("The provider did not complete the sign-in. Start again.");
  }
  if (!idToken) throw new OidcError("The provider did not complete the sign-in. Start again.");
  const session = await oidcSession(flow.server, { idToken, nonce: flow.nonce }, options.fetcher);
  return { server: flow.server, intent: flow.intent, session, setupToken: flow.setupToken };
}
