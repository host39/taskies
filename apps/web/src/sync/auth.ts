// Sign-in to a Taskies server (rsauth password sign-in, mounted at `/api/auth`). The schemas
// mirror the parts of `@rsauth/contracts` (rsauth `docs/integration.md`, section 10) the app
// reads; the package itself is not a dependency yet, so these are kept to what is used and
// lenient about fields a newer server may add.

import { apiRoutes, errorResponseSchema, REQUEST_ID_HEADER } from "@taskies/contracts";
import type { Fetch } from "@web/sync/types";
import { z } from "zod";

const userSchema = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string(),
});

const signInSchema = z.object({
  data: z.object({ token: z.string().min(1), expiresAt: z.string(), user: userSchema }),
});

const setupSchema = z.object({
  data: z.object({
    needsSetup: z.boolean(),
    registrationOpen: z.boolean(),
    methods: z.array(z.string()).default(["password"]),
  }),
});

export type Setup = z.output<typeof setupSchema>["data"];
export type SignIn = z.output<typeof signInSchema>["data"];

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
  options: { method?: string; body?: unknown; token?: string; fetcher?: Fetch } = {}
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

export async function signIn(
  url: string,
  credentials: { username: string; password: string },
  fetcher?: Fetch
): Promise<SignIn> {
  return (
    await call(signInSchema, url, apiRoutes.login, {
      method: "POST",
      body: credentials,
      fetcher,
    })
  ).data;
}

/** Creates an account (the first one with the server's setup token) and signs in. */
export async function register(
  url: string,
  input: { username: string; password: string; displayName: string; setupToken?: string },
  fetcher?: Fetch
): Promise<SignIn> {
  const body = { ...input, setupToken: input.setupToken?.trim() || undefined };
  return (await call(signInSchema, url, apiRoutes.register, { method: "POST", body, fetcher }))
    .data;
}

/** Revokes the session on the server. A server that cannot be reached is ignored. */
export async function signOut(url: string, token: string, fetcher?: Fetch): Promise<void> {
  try {
    await call(z.unknown(), url, apiRoutes.logout, { method: "POST", token, fetcher });
  } catch {
    // The token is dropped on the device either way.
  }
}
