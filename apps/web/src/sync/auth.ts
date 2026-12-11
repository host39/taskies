// Sign-in to a Taskies server (rsauth, mounted at `/api/auth`): passwords over OPAQUE (rsauth
// ADR-011: the password never leaves the device; the client is rsauth's, bound in
// `@taskies/wasm/crypto`), OpenID Connect (the ID token exchange; the browser flow is in
// `@web/sync/oidc`) and email codes and links. The schemas
// mirror the parts of `@rsauth/contracts` (rsauth `docs/integration.md`, section 10) the app
// reads; the package itself is not a dependency yet, so these are kept to what is used and
// lenient about fields a newer server may add.

import { apiRoutes, errorResponseSchema, REQUEST_ID_HEADER } from "@taskies/contracts";
import {
  isOpaqueError,
  loadCrypto,
  type OpaqueClient,
  opaqueLogin,
  opaqueRegistration,
} from "@taskies/wasm/crypto";
import type { Fetch } from "@web/sync/types";
import { z } from "zod";

const userSchema = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string(),
  /** The account waits for an administrator's approval (OpenID Connect and email sign-up). */
  pending: z.boolean().default(false),
});

/** The OpenID Connect provider a server signs in with (`AUTH_OIDC_*`). */
const providerSchema = z.object({
  name: z.string(),
  issuer: z.string(),
  clientId: z.string(),
});

const signInSchema = z.object({
  data: z.object({ token: z.string().min(1), expiresAt: z.string(), user: userSchema }),
});

const setupSchema = z.object({
  data: z.object({
    needsSetup: z.boolean(),
    registrationOpen: z.boolean(),
    methods: z.array(z.string()).default(["password"]),
    oidc: providerSchema.optional(),
  }),
});

const startSchema = z.object({ data: z.object({ expiresInSecs: z.number() }) });

/** The answer to the OPAQUE sign-in start; the token goes back with the finish, once. */
const loginStartSchema = z.object({
  data: z.object({ login: z.string().min(1), credentialResponse: z.string().min(1) }),
});

/** The answer to the OPAQUE sign-up start. */
const registerStartSchema = z.object({
  data: z.object({ registration: z.string().min(1), registrationResponse: z.string().min(1) }),
});

export type Setup = z.output<typeof setupSchema>["data"];
export type SignIn = z.output<typeof signInSchema>["data"];
export type Provider = z.output<typeof providerSchema>;
/** A sign-in method a server may offer. */
export type Method = "password" | "oidc" | "email";

/** A failed auth call, with what a form shows. */
export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly field?: string,
    /** Seconds to keep the submit button disabled (429). */
    readonly wait?: number
  ) {
    super(message);
    this.name = "AuthError";
  }
}

/** The server's base URL without a trailing slash. */
export function baseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

async function call<T extends z.ZodType>(
  schema: T,
  url: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    fetcher?: Fetch;
    /** A sign-in: 202 means the account needs a second step (rsauth MFA). */
    signIn?: boolean;
  } = {}
): Promise<z.output<T>> {
  const headers: Record<string, string> = { [REQUEST_ID_HEADER]: crypto.randomUUID() };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(`${baseUrl(url)}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new AuthError(
      "The server cannot be reached. Check the address and that it allows this site.",
      0
    );
  }
  const json: unknown =
    response.status === 204 ? undefined : await response.json().catch(() => undefined);
  if (!response.ok) {
    const body = errorResponseSchema.safeParse(json).data;
    const header = Number(response.headers.get("retry-after"));
    const detail = body?.details?.retryAfterSecs;
    const wait = typeof detail === "number" ? detail : header > 0 ? header : undefined;
    throw new AuthError(
      body?.error ?? `The server answered ${response.status}.`,
      response.status,
      body?.code,
      body?.field,
      wait
    );
  }
  if (options.signIn && response.status === 202) {
    throw new AuthError(
      "This account needs a second sign-in step, which this app does not offer yet.",
      202,
      "MFA_REQUIRED"
    );
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new AuthError("This does not look like a Taskies server.", response.status);
  }
  return parsed.data;
}

/** Whether the server waits for its first account, and if anyone may sign up. */
export async function setupStatus(url: string, fetcher?: Fetch): Promise<Setup> {
  return (await call(setupSchema, url, apiRoutes.setup, { fetcher })).data;
}

const WRONG = "Wrong username or password.";

/** An OPAQUE client failure as what the form shows. */
function opaqueFailure(error: unknown): AuthError {
  if (isOpaqueError(error, "WrongPassword")) {
    return new AuthError(WRONG, 401, "INVALID_CREDENTIALS");
  }
  if (isOpaqueError(error, "WeakPassword")) {
    return new AuthError(
      "Use a password of at least 12 characters.",
      400,
      "VALIDATION_ERROR",
      "password"
    );
  }
  if (isOpaqueError(error, "Malformed")) {
    return new AuthError("This does not look like a Taskies server.", 0);
  }
  return new AuthError("Signing in failed on this device.", 0);
}

/** Starts an OPAQUE client; its failures (a short new password) become form errors. */
async function opaque(start: (password: string) => OpaqueClient, password: string) {
  await loadCrypto();
  try {
    return start(password);
  } catch (caught) {
    throw opaqueFailure(caught);
  }
}

/** Sends the client's first message; frees the client when the start fails. */
async function first<T>(client: OpaqueClient, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (caught) {
    client.free();
    throw caught;
  }
}

/** The client's second message for the server's answer. */
function second(client: OpaqueClient, response: string): string {
  try {
    return client.finish(response);
  } catch (caught) {
    throw opaqueFailure(caught);
  }
}

/**
 * Signs in with a password over OPAQUE: two round trips, and the password stays on the device. A
 * wrong password (or an unknown user) fails on the device after the first; the server counts the
 * start as a failed attempt either way.
 */
export async function signIn(
  url: string,
  credentials: { username: string; password: string },
  fetcher?: Fetch
): Promise<SignIn> {
  const client = await opaque(opaqueLogin, credentials.password);
  const body = { username: credentials.username, credentialRequest: client.request };
  const started = await first(client, async () => {
    const options = { method: "POST", body, fetcher };
    return (await call(loginStartSchema, url, apiRoutes.opaqueLoginStart, options)).data;
  });
  const finish = {
    login: started.login,
    credentialFinalization: second(client, started.credentialResponse),
  };
  try {
    return (
      await call(signInSchema, url, apiRoutes.opaqueLoginFinish, {
        method: "POST",
        body: finish,
        fetcher,
        signIn: true,
      })
    ).data;
  } catch (caught) {
    if (caught instanceof AuthError && caught.status === 401) {
      throw new AuthError(WRONG, 401, caught.code);
    }
    throw caught;
  }
}

/**
 * Creates an account over OPAQUE (the first one with the server's setup token) and signs in. The
 * server never sees the password, so the client checks its length (12 to 256 bytes).
 */
export async function register(
  url: string,
  input: { username: string; password: string; displayName: string; setupToken?: string },
  fetcher?: Fetch
): Promise<SignIn> {
  const client = await opaque(opaqueRegistration, input.password);
  const body = { username: input.username, registrationRequest: client.request };
  const started = await first(client, async () => {
    const options = { method: "POST", body, fetcher };
    return (await call(registerStartSchema, url, apiRoutes.opaqueRegisterStart, options)).data;
  });
  const finish = {
    registration: started.registration,
    displayName: input.displayName,
    setupToken: input.setupToken?.trim() || undefined,
    registrationRecord: second(client, started.registrationResponse),
  };
  return (
    await call(signInSchema, url, apiRoutes.opaqueRegisterFinish, {
      method: "POST",
      body: finish,
      fetcher,
    })
  ).data;
}

/** Exchanges an ID token from the server's OpenID Connect provider for a session, once. */
export async function oidcSession(
  url: string,
  body: { idToken: string; nonce: string },
  fetcher?: Fetch
): Promise<SignIn> {
  return (await call(signInSchema, url, apiRoutes.oidcSession, { method: "POST", body, fetcher }))
    .data;
}

/**
 * Asks the server to mail a sign-in code and link to `email`. It answers alike for every address;
 * returns how long the code works, in seconds.
 */
export async function emailStart(url: string, email: string, fetcher?: Fetch): Promise<number> {
  const body = { email: email.trim() };
  return (await call(startSchema, url, apiRoutes.emailStart, { method: "POST", body, fetcher }))
    .data.expiresInSecs;
}

/** Redeems the mailed code (with its address) or the link's token for a session. */
export async function emailVerify(
  url: string,
  body: { email: string; code: string } | { token: string },
  fetcher?: Fetch
): Promise<SignIn> {
  const input = "token" in body ? body : { email: body.email.trim(), code: body.code.trim() };
  return (
    await call(signInSchema, url, apiRoutes.emailVerify, { method: "POST", body: input, fetcher })
  ).data;
}

/**
 * First run without passwords: with the server's setup token, the account just signed in with
 * OpenID Connect or email becomes the server's first administrator.
 */
export async function claimSetup(
  url: string,
  method: "oidc" | "email",
  token: string,
  setupToken: string,
  fetcher?: Fetch
): Promise<void> {
  const path = method === "oidc" ? apiRoutes.oidcSetup : apiRoutes.emailSetup;
  const body = { setupToken: setupToken.trim() };
  await call(z.unknown(), url, path, { method: "POST", body, token, fetcher });
}

/** Revokes the session on the server. A server that cannot be reached is ignored. */
export async function signOut(url: string, token: string, fetcher?: Fetch): Promise<void> {
  try {
    await call(z.unknown(), url, apiRoutes.logout, { method: "POST", token, fetcher });
  } catch {
    // The token is dropped on the device either way.
  }
}
