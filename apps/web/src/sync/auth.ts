// Sign-in to a Taskies server (rsauth, mounted at `/api/auth`): passwords over OPAQUE (rsauth
// ADR-011: the password never leaves the device; the client is rsauth's, bound in
// `@taskies/wasm/crypto` and run in a worker by `@web/sync/opaque/flow`), OpenID Connect (the
// ID token exchange; the browser flow is in `@web/sync/oidc`) and email codes and links, each
// password or email sign-in with rsauth's second step where the account has two-factor
// authentication; the request a pending account sends to the administrators and their decision
// (rsauth ADR-014); password recovery by email (ADR-013); and password changes. Every OPAQUE finish
// also gives the export key (rsauth ADR-016) that unlocks the vault's password slot: it is
// returned to the caller, held in memory only, and zeroed once used. A password sign-in under the
// server's previous OPAQUE setup moves the record to the current one right away (the rekey of
// rsauth ADR-017), in the same worker, which still holds the password. The response schemas
// cover the fields the app reads.

import {
  type accessTokenChoiceSchema,
  authRoutes,
  bindToServer,
  codeForServer,
  emailDeviceBodySchema,
  emailStartBodySchema,
  emailStartRequestSchema,
  emailVerifyRequestSchema,
  enrollmentBodySchema,
  enrollPassword,
  newPasswordSchema,
  opaqueEnrollStartBodySchema,
  passwordSetBodySchema,
  type RecoveryPost,
  redeemPasswordRecovery,
  setupStatusResponseSchema,
  startPasswordRecovery,
} from "@rsauth/contracts";
import { apiRoutes, errorResponseSchema } from "@taskies/contracts";
import { isOpaqueError } from "@taskies/wasm/crypto";
import { log } from "@web/logging";
import { deviceToken, keepDevice } from "@web/sync/devices";
import { keepMailDevice, mailDevice } from "@web/sync/mail-device";
import { type OpaqueFlow, type OpaqueResult, opaqueFlow } from "@web/sync/opaque/flow";
import type { OpaqueWork } from "@web/sync/opaque/protocol";
import { accountRequest } from "@web/sync/request";
import type { Fetch } from "@web/sync/types";
import { z } from "zod";

const userSchema = z.object({
  id: z.string().min(1),
  username: z.string(),
  displayName: z.string(),
  email: z.string().optional(),
  /** The account waits for an administrator's approval (any method, `AUTH_REGISTRATION=pending`). */
  pending: z.boolean(),
});

/**
 * A session. After a password sign-in whose record is still under the server's previous OPAQUE
 * setup, `rekey` is the grant to register the password again under the current one (rsauth
 * ADR-017): single use, never logged or stored.
 */
const signInSchema = z.object({
  data: z.object({
    token: z.string().min(1),
    expiresAt: z.string(),
    user: userSchema,
    rekey: z.string().min(1).optional(),
    /** This device's token (`@web/sync/devices`), after a password sign-in. */
    device: z.string().min(1).optional(),
  }),
});

/** Second factors this app offers. A factor of another kind is left out: the app cannot run it. */
const FACTORS = ["totp", "webauthn", "recovery_code"] as const;
export type Factor = (typeof FACTORS)[number];

/**
 * The `202` answer of a password or email sign-in while the account needs a second step: no
 * session yet. `mfa_required` continues with a code or a security key, `mfa_enrollment_required`
 * with a new authenticator app. The challenge stays in memory only.
 */
const stepSchema = z.object({
  data: z.object({
    status: z.enum(["mfa_required", "mfa_enrollment_required"]),
    challenge: z.string().min(1),
    factors: z
      .array(z.string())
      .default([])
      .transform((values) =>
        values.filter((value): value is Factor => FACTORS.includes(value as Factor))
      ),
    expiresAt: z.string(),
    /** The rekey grant of a password sign-in, usable once the step finished (rsauth ADR-017). */
    rekey: z.string().min(1).optional(),
  }),
});

/** A session (`200`), or the second step it waits for (`202`). */
const outcomeSchema = z.union([signInSchema, stepSchema]);

/** A new authenticator secret, shown once: type `secret`, or open `uri` in the app. */
const totpSchema = z.object({ data: z.object({ secret: z.string().min(1), uri: z.string() }) });

/** Options for `navigator.credentials.get` (WebAuthn Level 3 JSON) of the second step. */
const keyOptionsSchema = z.object({
  data: z.object({
    challenge: z.string().min(1),
    timeout: z.number().int().nonnegative(),
    rpId: z.string(),
    allowCredentials: z.array(
      z.object({
        type: z.literal("public-key"),
        id: z.string(),
        transports: z.array(z.string()).optional(),
      })
    ),
    userVerification: z.string(),
  }),
});

const setupSchema = z.object({
  data: setupStatusResponseSchema
    .pick({
      needsSetup: true,
      registration: true,
      oidc: true,
      passwordRecovery: true,
      passwordMinLength: true,
      administratorPasswordEnrollment: true,
      administratorMfaReset: true,
      accessTokenChoice: true,
      emailCaptcha: true,
      endToEndByDefault: true,
    })
    // Ignore unfamiliar sign-in methods without hiding the supported ones.
    .extend({ methods: z.array(z.string()) }),
});

/** The answer to the OPAQUE sign-in start; the token goes back with the finish, once. */
const loginStartSchema = z.object({
  data: z.object({ login: z.string().min(1), credentialResponse: z.string().min(1) }),
});

/** The answer to the OPAQUE sign-up start. */
const registerStartSchema = z.object({
  data: z.object({ registration: z.string().min(1), registrationResponse: z.string().min(1) }),
});

/** The answer to the OPAQUE password change start: one login and one registration response. */
const changeStartSchema = z.object({
  data: z.object({
    change: z.string().min(1),
    credentialResponse: z.string().min(1),
    registrationResponse: z.string().min(1),
  }),
});

/** The signed-in account (`GET /auth/me`). */
const meSchema = z.object({
  data: userSchema,
});

const verdictSchema = z.enum(["approve", "reject"]);

/** A signup request as the decision page shows it (`POST /auth/signup/review`). */
const reviewSchema = z.object({
  data: z.object({
    user: userSchema,
    verdict: verdictSchema,
    method: z.string(),
    email: z.string().optional(),
    emailVerified: z.boolean(),
    note: z.string().optional(),
    requestedAt: z.string(),
    expiresAt: z.string(),
  }),
});

const decisionSchema = z.object({ data: z.object({ user: userSchema, verdict: verdictSchema }) });

export type Setup = z.output<typeof setupSchema>["data"];
export type AccessTokenChoice = z.output<typeof accessTokenChoiceSchema>;
export type PasswordSet = z.output<typeof passwordSetBodySchema>["data"];
export type SignIn = z.output<typeof signInSchema>["data"];
export type MfaStep = z.output<typeof stepSchema>["data"];
export type TotpSetup = z.output<typeof totpSchema>["data"];
export type KeyOptions = z.output<typeof keyOptionsSchema>["data"];
/** A security key's assertion, as `credential.toJSON()` writes it. */
export type Assertion = {
  id: string;
  rawId: string;
  type: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
  authenticatorAttachment?: string;
  clientExtensionResults: Record<string, never>;
};
/**
 * The export keys of a password sign-in (rsauth ADR-016): `exportKey` of the sign-in, and `next`
 * of the record a rekey just registered under the server's current OPAQUE setup (rsauth ADR-017),
 * which replaces it: the vault's password slot opens with `exportKey` and is wrapped again with
 * `next`. Keep both in memory only, and zero both once used ({@link wipe}).
 */
export type ExportKeys = { exportKey: Uint8Array; next?: Uint8Array };

/**
 * The rekey of a password sign-in that waits for its second step (rsauth ADR-017): the sign-in's
 * worker still holds the password. `run` registers it again with the step's session and returns
 * the new export key, or `undefined` when the move failed (logged; the next sign-in tries again).
 * `drop` gives it up. Either ends the worker, and so does the step's expiry.
 */
export type Rekey = { run(token: string): Promise<Uint8Array | undefined>; drop(): void };

/**
 * A password sign-in or sign-up, with the export keys of its OPAQUE finish (see
 * {@link ExportKeys}). A sign-in that waits for its second step may carry a pending `rekey`.
 */
export type Signed<T> = ExportKeys & { outcome: T; rekey?: Rekey };
export type Provider = NonNullable<Setup["oidc"]>;
export type Review = z.output<typeof reviewSchema>["data"];
export type Decision = z.output<typeof decisionSchema>["data"];
export type Verdict = z.output<typeof verdictSchema>;
/** A sign-in method a server may offer. */
export type Method = "password" | "oidc" | "email" | "forward";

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

/** Validated transport for auth and administration requests. Redirects are refused. */
export async function call<T extends z.ZodType>(
  schema: T,
  url: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    fetcher?: Fetch;
  } = {}
): Promise<z.output<T>> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let response: Response;
  try {
    response = await accountRequest(options.fetcher ?? fetch, `${baseUrl(url)}${path}`, {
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

/** Whether a sign-in answered with a second step instead of a session. */
export function isStep(outcome: SignIn | MfaStep): outcome is MfaStep {
  return "challenge" in outcome;
}

/** Whether the second step ran out of time; the person signs in again then. */
export function expired(step: MfaStep, now = Date.now()): boolean {
  const end = Date.parse(step.expiresAt);
  return Number.isFinite(end) && now >= end;
}

/** Whether the server waits for its first account, and if anyone may sign up. */
export async function setupStatus(url: string, fetcher?: Fetch): Promise<Setup> {
  return (await call(setupSchema, url, apiRoutes.setup, { fetcher })).data;
}

const WRONG = "Wrong username or password.";

function passwordSignInFailure(caught: unknown, setup?: Setup): never {
  if (!(caught instanceof AuthError && caught.code === "INVALID_CREDENTIALS")) throw caught;
  const help = [WRONG, "Try a device you’ve used before."];
  if (setup?.passwordRecovery) help.push("Try resetting your password by email.");
  if (setup?.administratorPasswordEnrollment) {
    help.push("Ask an administrator for a password setup link.");
  }
  if (setup?.administratorMfaReset) {
    help.push(
      "If you lost your second factor, an administrator can reset two-step sign-in separately."
    );
  }
  throw new AuthError(help.join(" "), caught.status, caught.code, caught.field, caught.wait);
}

/** A reset cannot discard the last second factor. A link may have opened on a different
 * device, so check the public setup without forwarding the link, password or session. */
export async function passwordResetFailure(
  caught: unknown,
  url: string,
  fetcher: Fetch | undefined,
  actor: "self" | "administrator"
): Promise<never> {
  if (!(caught instanceof AuthError && caught.status === 403 && caught.code === "FORBIDDEN")) {
    throw caught;
  }
  const setup = await setupStatus(url, fetcher).catch(() => undefined);
  const help = [
    "The server refused this password reset because it would remove the last second factor.",
  ];
  if (actor === "administrator") {
    help.push("Ask the account owner to try another sign-in method they’ve set up.");
    if (setup?.administratorMfaReset) help.push("If needed, reset two-step sign-in separately.");
  } else {
    help.push("Try another sign-in method you’ve set up.");
    if (setup?.administratorMfaReset) {
      help.push("If needed, ask an administrator to reset two-step sign-in separately.");
    }
  }
  throw new AuthError(help.join(" "), caught.status, caught.code, caught.field, caught.wait);
}

async function mailedCode(url: string, typed: string): Promise<string> {
  const code = await codeForServer(url, typed.trim());
  if (!code) {
    throw new AuthError(
      "Enter the complete code from the email for this server.",
      400,
      "INVALID_CODE",
      "code"
    );
  }
  return code;
}

/** A server that does not take a sign-in made for its address. */
function refusedAddress(url: string): string {
  return `The server refused a sign-in made for ${new URL(url).origin}. Check the address. The administrator sets it as AUTH_PUBLIC_URL.`;
}

/** An OPAQUE client failure as what the form shows. */
function opaqueFailure(error: unknown): AuthError {
  if (isOpaqueError(error, "WrongPassword")) {
    return new AuthError(WRONG, 401, "INVALID_CREDENTIALS");
  }
  if (isOpaqueError(error, "Malformed")) {
    return new AuthError("This does not look like a Taskies server.", 0);
  }
  return new AuthError("Signing in failed on this device.", 0);
}

/**
 * Starts an OPAQUE client in its own worker (the key stretching would freeze the page); its
 * failures (a short new password) become form errors.
 */
async function opaque(work: OpaqueWork, password: string): Promise<OpaqueFlow> {
  try {
    return await opaqueFlow(work, password);
  } catch (caught) {
    throw opaqueFailure(caught);
  }
}

/** The password sign-in work for the server at `url`. */
function loginTo(url: string): OpaqueWork {
  return { kind: "login", server: new URL(url).origin };
}

export function checkNewPassword(password: string, minLength: number): void {
  const checked = newPasswordSchema(minLength).safeParse(password);
  if (!checked.success) {
    throw new AuthError(
      checked.error.issues[0]?.message ?? "Choose a new password.",
      400,
      "VALIDATION_ERROR",
      "password"
    );
  }
}

function registrationWork(password: string, minLength: number): OpaqueWork {
  checkNewPassword(password, minLength);
  return { kind: "registration", minLength };
}

/** Sends the client's first message; ends the flow when the start fails. */
async function first<T>(flow: OpaqueFlow, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (caught) {
    flow.close();
    throw caught;
  }
}

/** The client's second message for the server's answer, and the operation's export key. */
async function second(flow: OpaqueFlow, response: string): Promise<OpaqueResult> {
  try {
    return await flow.finish(response);
  } catch (caught) {
    throw opaqueFailure(caught);
  }
}

/** Sends a finish; the export key is zeroed when the server refuses it. */
async function finished<T>(exportKey: Uint8Array, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (caught) {
    exportKey.fill(0);
    throw caught;
  }
}

/** Zeroes the export keys of a sign-in. */
export function wipe(keys: ExportKeys): void {
  keys.exportKey.fill(0);
  keys.next?.fill(0);
}

/**
 * The export key of the account's current password record: `next` after a rekey, with the
 * sign-in's zeroed, otherwise the sign-in's.
 */
export function latest(keys: ExportKeys): Uint8Array {
  if (!keys.next) return keys.exportKey;
  keys.exportKey.fill(0);
  return keys.next;
}

/**
 * Registers the password the sign-in's worker still holds again under the server's current
 * OPAQUE setup, with the rekey `grant` of the sign-in and its session `token` (rsauth ADR-017):
 * two round trips, the password never leaves the device. Returns the new record's export key, or
 * `undefined` when the move failed: the sign-in stands, the failure is logged (never the grant,
 * the token, or a key), and the next sign-in tries again. Ends the worker.
 */
async function move(
  url: string,
  flow: OpaqueFlow,
  grant: string,
  token: string,
  fetcher?: Fetch
): Promise<Uint8Array | undefined> {
  try {
    const registration = await flow.again();
    const body = { rekey: grant, registrationRequest: registration.request };
    const started = await first(registration, async () => {
      const options = { method: "POST", body, token, fetcher };
      return (await call(registerStartSchema, url, apiRoutes.opaqueRekeyStart, options)).data;
    });
    const { message, exportKey } = await registration.finish(started.registrationResponse);
    const finish = { registration: started.registration, registrationRecord: message };
    await finished(exportKey, async () => {
      const options = { method: "POST", body: finish, token, fetcher };
      await call(z.unknown(), url, apiRoutes.opaqueRekeyFinish, options);
    });
    return exportKey;
  } catch (caught) {
    log("warn", "web.auth.rekey.failed", {
      error: caught instanceof Error ? caught.name : "unknown",
      status: caught instanceof AuthError ? caught.status : undefined,
      code: caught instanceof AuthError ? caught.code : undefined,
    });
    return undefined;
  } finally {
    flow.close();
  }
}

/** The longest a worker holds the password for a second step, whatever the server's expiry says. */
export const REKEY_WAIT_MS = 10 * 60 * 1000;

/**
 * The rekey of a sign-in that waits for its second step: it runs with the step's session, once,
 * and the worker that holds the password ends at the latest when the step expires, or after
 * `REKEY_WAIT_MS`.
 */
function pending(url: string, flow: OpaqueFlow, step: MfaStep, fetcher?: Fetch): Rekey {
  const grant = step.rekey ?? "";
  let done = false;
  const end = Date.parse(step.expiresAt);
  const wait = Number.isFinite(end) ? Math.min(REKEY_WAIT_MS, Math.max(0, end - Date.now())) : 0;
  const timer = setTimeout(() => drop(), wait);
  function drop() {
    // A rekey that already started ends its own worker and settles its keys.
    if (done) return;
    done = true;
    clearTimeout(timer);
    flow.close();
  }
  return {
    async run(token) {
      if (done) return undefined;
      done = true;
      clearTimeout(timer);
      return move(url, flow, grant, token, fetcher);
    },
    drop,
  };
}

/**
 * Signs in with a password over OPAQUE: two round trips, and the password stays on the device. A
 * wrong password (or an unknown user) fails on the device after the first; the server counts the
 * start as a failed attempt either way. An account with two-factor authentication answers with
 * the second step instead of a session. The export key comes back with either. When the server
 * answers with a rekey grant (the record is under its previous OPAQUE setup, rsauth ADR-017), the
 * same password is registered again under the current setup right away, and `next` holds the new
 * export key; after a second step that is left to the returned `rekey`.
 */
export async function signIn(
  url: string,
  credentials: { username: string; password: string; setup?: Setup },
  fetcher?: Fetch
): Promise<Signed<SignIn | MfaStep>> {
  const { username, password } = credentials;
  const flow = await opaque(loginTo(url), password);
  const body = {
    username,
    credentialRequest: flow.request,
    device: deviceToken(url, username),
  };
  const started = await first(flow, async () => {
    const options = { method: "POST", body, fetcher };
    return (await call(loginStartSchema, url, apiRoutes.opaqueLoginStart, options)).data;
  }).catch((caught) => passwordSignInFailure(caught, credentials.setup));
  const { message, exportKey, serverProof } = await second(flow, started.credentialResponse).catch(
    (caught) => passwordSignInFailure(caught, credentials.setup)
  );
  const finish = { login: started.login, credentialFinalization: message, serverProof };
  const outcome = await first(flow, () =>
    finished(exportKey, async () => {
      try {
        const options = { method: "POST", body: finish, fetcher };
        return (await call(outcomeSchema, url, apiRoutes.opaqueLoginFinish, options)).data;
      } catch (caught) {
        // The device already proved the password, so it is the address.
        if (caught instanceof AuthError && caught.status === 401) {
          throw new AuthError(refusedAddress(url), 401, caught.code);
        }
        throw caught;
      }
    })
  );
  if (!isStep(outcome) && outcome.device) keepDevice(url, username, outcome.device);
  if (!outcome.rekey) {
    flow.close();
    return { outcome, exportKey };
  }
  if (isStep(outcome)) return { outcome, exportKey, rekey: pending(url, flow, outcome, fetcher) };
  return { outcome, exportKey, next: await move(url, flow, outcome.rekey, outcome.token, fetcher) };
}

/**
 * Creates an account over OPAQUE (the first one with the server's setup token) and signs in. The
 * server never sees the password, so the client checks the setup's password policy. The new
 * password's export key comes back with the session.
 */
export async function register(
  url: string,
  input: {
    username: string;
    password: string;
    displayName: string;
    setupToken?: string;
    passwordMinLength?: number;
  },
  fetcher?: Fetch
): Promise<Signed<SignIn>> {
  const minimum = input.passwordMinLength ?? (await setupStatus(url, fetcher)).passwordMinLength;
  const flow = await opaque(registrationWork(input.password, minimum), input.password);
  const body = { username: input.username, registrationRequest: flow.request };
  const started = await first(flow, async () => {
    const options = { method: "POST", body, fetcher };
    return (await call(registerStartSchema, url, apiRoutes.opaqueRegisterStart, options)).data;
  });
  const { message, exportKey } = await second(flow, started.registrationResponse);
  const finish = {
    registration: started.registration,
    displayName: input.displayName,
    setupToken: input.setupToken?.trim() || undefined,
    registrationRecord: message,
  };
  const outcome = await finished(exportKey, async () => {
    const options = { method: "POST", body: finish, fetcher };
    return (await call(signInSchema, url, apiRoutes.opaqueRegisterFinish, options)).data;
  });
  return { outcome, exportKey };
}

/**
 * Changes the signed-in account's password over OPAQUE (`POST /auth/opaque/password/start` and
 * `/finish`): a sign-in with the current password and a registration of the new one, in one round
 * trip, so neither leaves the device. Signs out the account's other sessions. Returns what it ended
 * and the new password's export key, to wrap the vault's password slot again right away (rsauth ADR-016);
 * the current password's is zeroed. A wrong current password fails on the device.
 */
export async function changePassword(
  url: string,
  token: string,
  passwords: { username: string; current: string; next: string; passwordMinLength?: number },
  fetcher?: Fetch
): Promise<PasswordSet & { exportKey: Uint8Array }> {
  const minimum =
    passwords.passwordMinLength ?? (await setupStatus(url, fetcher)).passwordMinLength;
  const work = registrationWork(passwords.next, minimum);
  const login = await opaque(loginTo(url), passwords.current);
  let registration: OpaqueFlow;
  try {
    registration = await opaque(work, passwords.next);
  } catch (caught) {
    login.close();
    throw caught;
  }
  const body = {
    credentialRequest: login.request,
    registrationRequest: registration.request,
    device: deviceToken(url, passwords.username),
  };
  const started = await first(login, () =>
    first(registration, async () => {
      const options = { method: "POST", body, token, fetcher };
      return (await call(changeStartSchema, url, apiRoutes.opaquePasswordStart, options)).data;
    })
  );
  let proof: OpaqueResult;
  try {
    proof = await login.finish(started.credentialResponse);
  } catch (caught) {
    registration.close();
    if (isOpaqueError(caught, "WrongPassword")) {
      throw new AuthError("The current password is wrong.", 400, "VALIDATION_ERROR", "current");
    }
    throw opaqueFailure(caught);
  }
  // The sign-in only proves the current password: no rekey, and only the new password's export
  // key is of use.
  login.close();
  proof.exportKey.fill(0);
  const record = await second(registration, started.registrationResponse);
  const finish = {
    change: started.change,
    credentialFinalization: proof.message,
    serverProof: proof.serverProof,
    registrationRecord: record.message,
  };
  const ended = await finished(record.exportKey, async () => {
    const options = { method: "POST", body: finish, token, fetcher };
    return (await call(passwordSetBodySchema, url, apiRoutes.opaquePasswordFinish, options)).data;
  });
  return { ...ended, exportKey: record.exportKey };
}

/** What a new password ended, and who can still sign in, for the person to check. */
export function endedNote(ended: PasswordSet): string {
  const notes: string[] = [];
  if (ended.passkeysEnded > 0) {
    notes.push("Passkeys no longer sign in: add them again under Two-step sign-in.");
  }
  if (ended.signInEmail) {
    notes.push(`Codes mailed to ${ended.signInEmail} can still sign in.`);
  }
  return notes.join(" ");
}

/** The stable ID and profile of the user authenticated by this session. */
export async function signedInUser(url: string, token: string, fetcher?: Fetch) {
  return (await call(meSchema, url, apiRoutes.me, { token, fetcher })).data;
}

/** The address whose mailed codes sign in to the account. */
export async function emailAddress(
  url: string,
  token: string,
  fetcher?: Fetch
): Promise<string | undefined> {
  return (await signedInUser(url, token, fetcher)).email;
}

/**
 * Removes the account's email address, so mailed codes no longer sign in or recover the password;
 * the account's other sessions end. Needs a recent sign-in (`REAUTH_REQUIRED`).
 */
export async function removeEmail(url: string, token: string, fetcher?: Fetch): Promise<void> {
  await call(z.unknown(), url, apiRoutes.email, { method: "DELETE", token, fetcher });
}

/**
 * Confirms the signed-in account's password (`POST /auth/opaque/confirm`), which the server wants
 * before the first second factor and every sign-in passkey (`REAUTH_REQUIRED`).
 */
export async function confirmPassword(
  url: string,
  token: string,
  password: string,
  fetcher?: Fetch
): Promise<void> {
  const { username } = (await call(meSchema, url, apiRoutes.me, { token, fetcher })).data;
  const flow = await opaque(loginTo(url), password);
  try {
    const body = {
      username,
      credentialRequest: flow.request,
      device: deviceToken(url, username),
    };
    const start = { method: "POST", body, fetcher };
    const started = (await call(loginStartSchema, url, apiRoutes.opaqueLoginStart, start)).data;
    const proof = await second(flow, started.credentialResponse);
    proof.exportKey.fill(0);
    const finish = {
      login: started.login,
      credentialFinalization: proof.message,
      serverProof: proof.serverProof,
    };
    const options = { method: "POST", body: finish, token, fetcher };
    await call(z.unknown(), url, apiRoutes.opaqueConfirm, options);
  } finally {
    flow.close();
  }
}

/**
 * The export keys of the account's current password, for a password slot: signs in once more over
 * OPAQUE with `password` (the account's username from `GET /auth/me`), which also moves the record
 * to the server's current setup when it asks (rsauth ADR-017), and signs that session out again;
 * a second step it asks for is left to expire. A wrong password throws like a sign-in.
 */
export async function passwordKey(
  url: string,
  token: string,
  password: string,
  fetcher?: Fetch
): Promise<ExportKeys> {
  const { username } = (await call(meSchema, url, apiRoutes.me, { token, fetcher })).data;
  const { outcome, exportKey, next, rekey } = await signIn(url, { username, password }, fetcher);
  rekey?.drop();
  try {
    if (!isStep(outcome)) await signOut(url, outcome.token, fetcher);
  } catch (caught) {
    wipe({ exportKey, next });
    throw caught;
  }
  return { exportKey, next };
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
 * Whether this page can sign in through the portal in front of the server (rsauth ADR-021): the
 * portal's cookie goes along only from a web page on the server's own address.
 */
export function offersForward(setup: Setup, url: string, page: string | undefined): boolean {
  return setup.methods.includes("forward") && page !== undefined && new URL(url).origin === page;
}

/** Trades the portal's sign-in for a session, then uses it to claim first-run setup when needed. */
export async function forwardSession(
  url: string,
  setupToken?: string,
  fetcher?: Fetch
): Promise<SignIn> {
  try {
    const { data: session } = await call(signInSchema, url, apiRoutes.forwardSession, {
      method: "POST",
      fetcher,
    });
    if (setupToken === undefined) return session;
    try {
      const { data: user } = await call(meSchema, url, apiRoutes.forwardSetup, {
        method: "POST",
        body: { setupToken: setupToken.trim() },
        token: session.token,
        fetcher,
      });
      return { ...session, user };
    } catch (error) {
      // The setup did not give the app a usable account. Revoke the provisional session.
      await signOut(url, session.token, fetcher);
      throw error;
    }
  } catch (error) {
    // The portal answers an ended session with its own page, on another address.
    if (!(error instanceof AuthError) || error.status !== 0) throw error;
    throw new AuthError("Your single sign-on may have ended. Reload this page, then try again.", 0);
  }
}

type MailStart = { email: string; captcha?: string };
type MailProof = { email: string; code: string; request: string } | { token: string };

function mailStart(url: string, { email, captcha }: MailStart) {
  const parsed = emailStartRequestSchema.safeParse({
    email,
    captcha,
    device: mailDevice(url, email),
  });
  if (!parsed.success) {
    throw new AuthError("Enter a valid email address.", 400, "VALIDATION_ERROR", "email");
  }
  return parsed.data;
}

export async function mailCaptcha(url: string, required: boolean): Promise<string | undefined> {
  if (!required) return undefined;
  const { verifyMailCaptcha } = await import("@web/sync/mail-captcha");
  return verifyMailCaptcha(url);
}

export type MailDelivery = { request: string; sentAt: number; expiresAt: number };
export const MAIL_RESEND_DELAY = 30_000;

export function trackMail({
  request,
  expiresInSecs,
}: z.output<typeof emailStartBodySchema>["data"]) {
  const sentAt = Date.now();
  return { request, sentAt, expiresAt: sentAt + expiresInSecs * 1000 };
}

/** A device allowance is optional. Its failure must not undo a sign-in or address change. */
export async function rememberEmailDevice(
  url: string,
  { user, token }: Pick<SignIn, "user" | "token">,
  fetcher?: Fetch
) {
  if (!user.email || user.pending || mailDevice(url, user.email)) return;
  try {
    const { data } = await call(emailDeviceBodySchema, url, `/api${authRoutes.emailDevice}`, {
      method: "POST",
      token,
      fetcher,
    });
    keepMailDevice(url, user.email, data);
  } catch {
    // The device can still request mail within the unrecognized-device allowance.
  }
}

export async function emailStart(url: string, start: MailStart, fetcher?: Fetch) {
  return (
    await call(emailStartBodySchema, url, apiRoutes.emailStart, {
      method: "POST",
      body: mailStart(url, start),
      fetcher,
    })
  ).data;
}

/**
 * Redeems the mailed code (with its address) or the link's token for a session, or the second
 * step an account with two-factor authentication needs.
 */
export async function emailVerify(
  url: string,
  body: MailProof,
  fetcher?: Fetch
): Promise<SignIn | MfaStep> {
  const parsed = emailVerifyRequestSchema.safeParse(
    "token" in body ? body : { ...body, code: await mailedCode(url, body.code) }
  );
  if (!parsed.success)
    throw new AuthError("Check the sign-in details from your email.", 400, "VALIDATION_ERROR");
  return (
    await call(outcomeSchema, url, apiRoutes.emailVerify, {
      method: "POST",
      body: parsed.data,
      fetcher,
    })
  ).data;
}

/** Posts the second step's body and reads the session it answers. */
async function finishStep(url: string, path: string, body: unknown, fetcher?: Fetch) {
  return (await call(signInSchema, url, path, { method: "POST", body, fetcher })).data;
}

/**
 * Finishes the second step with a six-digit authenticator code or an unused recovery code. A
 * wrong code answers `INVALID_CODE`; too many lock the step (`MFA_LOCKED`, with a wait).
 */
export async function verifyCode(
  url: string,
  challenge: string,
  code: string,
  fetcher?: Fetch
): Promise<SignIn> {
  return finishStep(url, apiRoutes.mfaVerify, { challenge, code: code.trim() }, fetcher);
}

/** The server's options with the challenge bound to the server, as every ceremony needs them. */
async function bound<T extends { challenge: string }>(url: string, options: T): Promise<T> {
  return { ...options, challenge: await bindToServer(url, options.challenge) };
}

/** Starts the security key factor of the second step: the options for the browser. */
export async function keyOptions(
  url: string,
  challenge: string,
  fetcher?: Fetch
): Promise<KeyOptions> {
  const options = { method: "POST", body: { challenge }, fetcher };
  return bound(url, (await call(keyOptionsSchema, url, apiRoutes.webauthnBegin, options)).data);
}

/** Finishes the second step with the security key's assertion. */
export async function verifyKey(
  url: string,
  challenge: string,
  credential: Assertion,
  fetcher?: Fetch
): Promise<SignIn> {
  return finishStep(url, apiRoutes.webauthnFinish, { challenge, credential }, fetcher);
}

/** Starts the authenticator app an enrollment step requires: its secret, shown once. */
export async function startTotp(
  url: string,
  challenge: string,
  fetcher?: Fetch
): Promise<TotpSetup> {
  const options = { method: "POST", body: { challenge }, fetcher };
  return (await call(totpSchema, url, apiRoutes.totpBegin, options)).data;
}

/** Confirms the new authenticator app with its current code, which finishes the sign-in. */
export async function confirmCode(
  url: string,
  challenge: string,
  code: string,
  fetcher?: Fetch,
  accessTokens?: AccessTokenChoice
): Promise<SignIn> {
  return finishStep(
    url,
    apiRoutes.totpConfirm,
    { challenge, code: code.trim(), accessTokens },
    fetcher
  );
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

/**
 * A pending account asks the administrators for approval (`POST /auth/signup`): an address to tell
 * the decision to (ignored when the account has a verified one) and a note, both optional. The
 * server mails the administrators; nothing is mailed before this. Asking again replaces the
 * request. A `404` means the server does not take requests (no `AUTH_SIGNUP_LINK_URL`).
 */
export async function requestSignup(
  url: string,
  token: string,
  input: { email?: string; note?: string },
  fetcher?: Fetch
): Promise<void> {
  const body = {
    email: input.email?.trim() || undefined,
    note: input.note?.trim() || undefined,
  };
  await call(z.unknown(), url, apiRoutes.signup, { method: "POST", body, token, fetcher });
}

/**
 * Reads the signup request behind an approval link's token, and what the link decides. Spends
 * nothing, so mail scanners that open the link change nothing. `token` is an administrator's
 * session, which the server always needs: the link alone decides nothing.
 */
export async function reviewSignup(
  url: string,
  link: string,
  token?: string,
  fetcher?: Fetch
): Promise<Review> {
  const options = { method: "POST", body: { token: link }, token, fetcher };
  return (await call(reviewSchema, url, apiRoutes.signupReview, options)).data;
}

/** Approves or rejects (the link's own verdict) the signup request behind an approval link, once. */
export async function decideSignup(
  url: string,
  link: string,
  token?: string,
  fetcher?: Fetch
): Promise<Decision> {
  const options = { method: "POST", body: { token: link }, token, fetcher };
  return (await call(decisionSchema, url, apiRoutes.signupDecide, options)).data;
}

export async function forgotPassword(url: string, start: MailStart, fetcher?: Fetch) {
  const post = recoveryPost(emailStartBodySchema, url, fetcher);
  return startPasswordRecovery(post, mailStart(url, start));
}

/**
 * Redeems the recovery code (with its address) or the link's token, once: every session of the
 * account ends, and the answer's enrollment sets the new password with {@link enroll}. The old
 * password works until then.
 */
export async function resetPassword(url: string, body: MailProof, fetcher?: Fetch) {
  const input = "token" in body ? body : { ...body, code: await mailedCode(url, body.code) };
  const post = recoveryPost(enrollmentBodySchema, url, fetcher);
  try {
    return await redeemPasswordRecovery(post, input);
  } catch (caught) {
    if (caught instanceof z.ZodError) {
      throw new AuthError("Check the recovery details from your email.", 400, "VALIDATION_ERROR");
    }
    return passwordResetFailure(caught, url, fetcher, "self");
  }
}

function recoveryPost(schema: z.ZodType, url: string, fetcher?: Fetch): RecoveryPost {
  return (route, body) => call(schema, url, `/api${route}`, { method: "POST", body, fetcher });
}

/** Sets a password through recovery or an administrator's invitation. */
export async function enroll(
  url: string,
  enrollment: string,
  password: string,
  fetcher?: Fetch,
  passwordMinLength?: number
): Promise<PasswordSet & { username: string }> {
  const minimum = passwordMinLength ?? (await setupStatus(url, fetcher)).passwordMinLength;
  const flow = await opaque(registrationWork(password, minimum), password);
  const worker: { username?: string; registrationRecord?: string } = {};
  const post: RecoveryPost = async (route, body) => {
    const path = `/api${route}`;
    const options = { method: "POST", body, fetcher };
    if (path !== apiRoutes.opaqueEnrollStart) {
      return call(passwordSetBodySchema, url, path, options).catch((caught) =>
        passwordResetFailure(caught, url, fetcher, "self")
      );
    }

    // The RSAuth helper's client is synchronous. Do the password work in the existing worker
    // while the helper awaits its start request, so the page stays responsive.
    const reply = await call(opaqueEnrollStartBodySchema, url, path, options);
    const { username, registrationResponse } = reply.data;
    const { message, exportKey } = await second(flow, registrationResponse);
    exportKey.fill(0);
    worker.username = username;
    worker.registrationRecord = message;
    return reply;
  };
  try {
    const ended = await enrollPassword(
      post,
      {
        startRegistration: () => ({
          clientRegistrationState: "",
          registrationRequest: flow.request,
        }),
        finishRegistration() {
          if (worker.registrationRecord === undefined) {
            throw new AuthError("Could not set the password on this device.", 0);
          }
          return { registrationRecord: worker.registrationRecord };
        },
      },
      enrollment,
      password,
      minimum
    );
    if (worker.username === undefined)
      throw new AuthError("This does not look like a Taskies server.", 0);
    return { ...ended, username: worker.username };
  } finally {
    flow.close();
  }
}

/**
 * Revokes the session on the server. A failure is logged (never the token) and tried once more;
 * after that it is ignored, as the token is dropped on the device either way.
 */
export async function signOut(url: string, token: string, fetcher?: Fetch): Promise<void> {
  for (const attempt of [1, 2]) {
    try {
      await call(z.unknown(), url, apiRoutes.logout, { method: "POST", token, fetcher });
      return;
    } catch (error) {
      log("warn", "web.auth.signout.failed", { attempt, error: String(error) });
    }
  }
}

// Managing two-factor sign-in of a signed-in account (rsauth `docs/integration.md`, "Manage
// Factors" and "Security Keys and Passkeys"). Every call takes the account's session token.
// Removing a factor and new recovery codes need a step-up and a fresh factor in the body;
// adding one needs a recent sign-in, or a step-up while the account has a factor. `proven` and
// `stepped` run those rules: a code or a key's assertion is asked for, never stored.

/** The account's two-factor state, from `GET /auth/me`. */
const statusSchema = z.object({
  data: z.object({
    mfa: z
      .object({
        factors: z
          .array(z.string())
          .default([])
          .transform((values) =>
            values.filter((value): value is Factor => FACTORS.includes(value as Factor))
          ),
        recoveryCodes: z.number().int().nonnegative(),
        required: z.boolean(),
      })
      .optional(),
  }),
});

/** Options for `navigator.credentials.create` (WebAuthn Level 3 JSON) of a new security key. */
const creationSchema = z.object({
  data: z.object({
    rp: z.object({ id: z.string(), name: z.string() }),
    user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
    challenge: z.string().min(1),
    pubKeyCredParams: z.array(z.object({ type: z.literal("public-key"), alg: z.number().int() })),
    timeout: z.number().int().nonnegative(),
    excludeCredentials: z.array(
      z.object({
        type: z.literal("public-key"),
        id: z.string(),
        transports: z.array(z.string()).optional(),
      })
    ),
    authenticatorSelection: z.object({
      residentKey: z.string(),
      requireResidentKey: z.boolean(),
      userVerification: z.string(),
    }),
    attestation: z.string(),
    extensions: z.object({ credProps: z.boolean() }).partial().default({}),
  }),
});

const passkeySchema = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().optional(),
  /** The key signs in on its own, without a password (a sign-in passkey, rsauth ADR-015). */
  signIn: z.boolean().optional(),
});

const passkeysSchema = z.object({ items: z.array(passkeySchema) });

const codesSchema = z.object({ data: z.object({ codes: z.array(z.string()) }) });

/** Two-factor sign-in of an account: the factors it has, recovery codes left, and if required. */
export type MfaStatus = NonNullable<z.output<typeof statusSchema>["data"]["mfa"]>;
export type CreationOptions = z.output<typeof creationSchema>["data"];
/** One of the account's security keys or passkeys. */
export type Passkey = z.output<typeof passkeySchema>;
/** A new security key's credential, as `credential.toJSON()` writes it. */
export type Registration = {
  id: string;
  rawId: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
  authenticatorAttachment?: string;
  clientExtensionResults: { credProps?: { rk?: boolean } };
};
/** A fresh second factor: a code (authenticator or recovery) or a security key's assertion. */
export type Proof = { code: string } | { credential: Assertion };

/** Mails a code to verify the new address, or to confirm the existing address. */
export async function mailConfirmation(
  url: string,
  token: string,
  email: string,
  fetcher?: Fetch
): Promise<void> {
  const options = { method: "POST", body: { email: email.trim() }, token, fetcher };
  await call(z.unknown(), url, apiRoutes.emailChange, options);
}

/** Verifies the address with the code of {@link mailConfirmation}. */
export async function confirmMailed(
  url: string,
  token: string,
  code: string,
  fetcher?: Fetch
): Promise<void> {
  const options = { method: "POST", body: { code: await mailedCode(url, code) }, token, fetcher };
  const { data: user } = await call(meSchema, url, apiRoutes.emailConfirm, options);
  void rememberEmailDevice(url, { user, token }, fetcher);
}

/** Whether a call failed with that error code. */
export function failed(error: unknown, code: string): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === code;
}

/** The body of a fresh factor, with a typed code trimmed. */
function proofBody(proof: Proof): Proof {
  return "code" in proof ? { code: proof.code.trim() } : proof;
}

/** The account's two-factor state; `null` when the server has two-factor sign-in off. */
export async function mfaStatus(
  url: string,
  token: string,
  fetcher?: Fetch
): Promise<MfaStatus | null> {
  return (await call(statusSchema, url, apiRoutes.me, { token, fetcher })).data.mfa ?? null;
}

/** The account's security keys, oldest first; `null` when the server does not offer keys. */
export async function listKeys(
  url: string,
  token: string,
  fetcher?: Fetch
): Promise<Passkey[] | null> {
  try {
    return (await call(passkeysSchema, url, apiRoutes.passkeys, { token, fetcher })).items;
  } catch (caught) {
    if (caught instanceof AuthError && (caught.status === 404 || caught.status === 405)) {
      return null;
    }
    throw caught;
  }
}

/** Raises the session for sensitive changes with a code or a key's assertion. */
export async function stepUp(
  url: string,
  token: string,
  proof: Proof,
  fetcher?: Fetch
): Promise<void> {
  const options = { method: "POST", body: proofBody(proof), token, fetcher };
  await call(z.unknown(), url, apiRoutes.mfaStepUp, options);
}

/** Options for a security key to answer a step-up or the fresh factor of a change. */
export async function stepUpOptions(
  url: string,
  token: string,
  fetcher?: Fetch
): Promise<KeyOptions> {
  const options = { method: "POST", body: {}, token, fetcher };
  const path = apiRoutes.webauthnStepUpBegin;
  return bound(url, (await call(keyOptionsSchema, url, path, options)).data);
}

/**
 * Starts a new authenticator app for the signed-in account: its secret, shown once. Fails with
 * `STEP_UP_REQUIRED` while the account has a security key, and `REAUTH_REQUIRED` when the
 * sign-in is too old.
 */
export async function beginTotp(url: string, token: string, fetcher?: Fetch): Promise<TotpSetup> {
  const options = { method: "POST", body: {}, token, fetcher };
  return (await call(totpSchema, url, apiRoutes.totpBegin, options)).data;
}

/** Confirms the new authenticator app with its current code; other sessions end. */
export async function finishTotp(
  url: string,
  token: string,
  code: string,
  fetcher?: Fetch,
  accessTokens?: AccessTokenChoice
): Promise<void> {
  const options = { method: "POST", body: { code: code.trim(), accessTokens }, token, fetcher };
  await call(z.unknown(), url, apiRoutes.totpConfirm, options);
}

/** Removes the authenticator app (and the recovery codes with it); other sessions end. */
export async function removeTotp(
  url: string,
  token: string,
  proof: Proof,
  fetcher?: Fetch,
  accessTokens?: AccessTokenChoice
): Promise<void> {
  const options = { method: "DELETE", body: { ...proofBody(proof), accessTokens }, token, fetcher };
  await call(z.unknown(), url, apiRoutes.totp, options);
}

/** New recovery codes, shown once; earlier ones stop working. */
export async function newCodes(
  url: string,
  token: string,
  proof: Proof,
  fetcher?: Fetch
): Promise<string[]> {
  const options = { method: "POST", body: proofBody(proof), token, fetcher };
  return (await call(codesSchema, url, apiRoutes.recoveryCodes, options)).data.codes;
}

/** Starts registering a security key: the options for the browser. Same rules as `beginTotp`. */
export async function keyCreation(
  url: string,
  token: string,
  fetcher?: Fetch
): Promise<CreationOptions> {
  const options = { method: "POST", body: {}, token, fetcher };
  const path = apiRoutes.webauthnRegisterBegin;
  return bound(url, (await call(creationSchema, url, path, options)).data);
}

/** Finishes registering a security key with the browser's credential; other sessions end. */
export async function addKey(
  url: string,
  token: string,
  credential: Registration,
  label: string,
  fetcher?: Fetch,
  accessTokens?: AccessTokenChoice
): Promise<void> {
  const body = { credential, label: label.trim() || undefined, accessTokens };
  await call(z.unknown(), url, apiRoutes.webauthnRegisterFinish, {
    method: "POST",
    body,
    token,
    fetcher,
  });
}

/** Removes a security key (and the recovery codes when no factor remains); other sessions end. */
export async function removeKey(
  url: string,
  token: string,
  id: string,
  proof: Proof,
  fetcher?: Fetch,
  accessTokens?: AccessTokenChoice
): Promise<void> {
  const path = `${apiRoutes.passkeys}/${encodeURIComponent(id)}`;
  const body = { ...proofBody(proof), accessTokens };
  await call(z.unknown(), url, path, { method: "DELETE", body, token, fetcher });
}

/**
 * Asks for a factor. `again` is true for the second one a change needs after a step-up: an
 * authenticator code works once, so the person waits for the next one or touches the key again.
 */
export type Ask = (again: boolean) => Promise<Proof>;

/**
 * Runs a change that takes a fresh factor. When the session needs a step-up first, the factor
 * steps it up (the server checks the step-up before it spends the factor), and the change runs
 * with a second one.
 */
export async function proven<T>(
  url: string,
  token: string,
  ask: Ask,
  change: (proof: Proof) => Promise<T>,
  fetcher?: Fetch
): Promise<T> {
  const proof = await ask(false);
  try {
    return await change(proof);
  } catch (caught) {
    if (!failed(caught, "STEP_UP_REQUIRED")) throw caught;
    await stepUp(url, token, proof, fetcher);
    return change(await ask(true));
  }
}

/**
 * Runs a call that adds the first factor or a sign-in passkey: on `REAUTH_REQUIRED`, `confirm` has
 * the person confirm it is them ({@link confirmPassword}, {@link confirmMailed}), then it retries.
 */
export async function confirmed<T>(
  confirm: () => Promise<void>,
  action: () => Promise<T>
): Promise<T> {
  try {
    return await action();
  } catch (caught) {
    if (!failed(caught, "REAUTH_REQUIRED")) throw caught;
    await confirm();
    return action();
  }
}

/** Runs a call that needs a recent step-up; on `STEP_UP_REQUIRED` asks for a factor, then retries. */
export async function stepped<T>(
  url: string,
  token: string,
  ask: Ask,
  action: () => Promise<T>,
  fetcher?: Fetch
): Promise<T> {
  try {
    return await action();
  } catch (caught) {
    if (!failed(caught, "STEP_UP_REQUIRED")) throw caught;
    await stepUp(url, token, await ask(false), fetcher);
    return action();
  }
}

// Passkey sign-in (rsauth ADR-015, `docs/sync.md`): with `passkey` in the server's methods, a
// passkey that verifies the user signs in on its own, without a username, for a session that
// needs no second step. A sign-in passkey is registered like a security key with
// `passkey: true`, and it is also a second factor after a password.

/** The answer to `POST /auth/passkey/begin`: the ceremony's token, once, and the browser's options. */
const passkeyBeginSchema = z.object({
  data: z.object({
    token: z.string().min(1),
    options: keyOptionsSchema.shape.data,
    expiresAt: z.string(),
  }),
});

/** A passkey sign-in under way: send `token` back with the passkey's assertion, once. */
export type PasskeyStart = z.output<typeof passkeyBeginSchema>["data"];

/** Whether the server offers passkey sign-in (`passkey` in `AUTH_METHODS`). */
export function offersPasskeys(setup: Setup | null): boolean {
  return setup?.methods.includes("passkey") ?? false;
}

/**
 * Starts a passkey sign-in: options for `navigator.credentials.get` that name no account (empty
 * `allowCredentials`), so they also work for the username field's autofill. The ceremony lasts 5
 * minutes and is used once.
 */
export async function passkeyBegin(url: string, fetcher?: Fetch): Promise<PasskeyStart> {
  const options = { method: "POST", body: {}, fetcher };
  const { data } = await call(passkeyBeginSchema, url, apiRoutes.passkeyBegin, options);
  return { ...data, options: await bound(url, data.options) };
}

/**
 * Finishes a passkey sign-in with the ceremony's token and the passkey's assertion (no PRF
 * results). Every refusal answers `PASSKEY_REJECTED` without saying why; a disabled account
 * `FORBIDDEN`, and too many failures from this address `RATE_LIMITED` with a wait.
 */
export async function passkeyFinish(
  url: string,
  token: string,
  credential: Assertion,
  fetcher?: Fetch
): Promise<SignIn> {
  return finishStep(url, apiRoutes.passkeyFinish, { token, credential }, fetcher);
}

/** Starts registering a passkey that signs in on its own: a discoverable, verified credential. */
export async function passkeyCreation(
  url: string,
  token: string,
  fetcher?: Fetch
): Promise<CreationOptions> {
  const options = { method: "POST", body: { passkey: true }, token, fetcher };
  const path = apiRoutes.webauthnRegisterBegin;
  return bound(url, (await call(creationSchema, url, path, options)).data);
}

/** Finishes registering a sign-in passkey, as {@link passkeyCreation} asked; other sessions end. */
export async function addPasskey(
  url: string,
  token: string,
  credential: Registration,
  label: string,
  fetcher?: Fetch,
  accessTokens?: AccessTokenChoice
): Promise<void> {
  const body = { credential, label: label.trim() || undefined, passkey: true, accessTokens };
  await call(z.unknown(), url, apiRoutes.webauthnRegisterFinish, {
    method: "POST",
    body,
    token,
    fetcher,
  });
}
