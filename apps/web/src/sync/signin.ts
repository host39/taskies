// What a sign-in that leaves the page (OpenID Connect redirect, email link) needs to finish: the
// server, and whether it adds a new Taskies account, signs an existing one in again, or links a
// Habits or Milestones server to one. The
// flows keep it in the browser's storage until they finish; nothing here is a credential.

import { log } from "@web/logging";
import {
  claimSetup,
  type ExportKeys,
  rememberEmailDevice,
  type SignIn,
  wipe,
} from "@web/sync/auth";
import type { PasswordUnlock, Sync } from "@web/sync/engine";
import type { PeerApp } from "@web/sync/peer";
import { z } from "zod";

/**
 * Where the session goes once signed in: a new account named `name`, an existing one, or the
 * link of the Taskies account `account` to a Habits or Milestones server.
 */
export type Intent =
  | { kind: "add"; name: string }
  | { kind: "again"; account: string }
  | { kind: "link"; account: string; app: PeerApp };

export const intentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("add"), name: z.string().max(120) }),
  z.object({ kind: z.literal("again"), account: z.string().min(1) }),
  z.object({
    kind: z.literal("link"),
    account: z.string().min(1),
    app: z.enum(["habits", "milestones"]),
  }),
]);

/** The settings section a finished sign-in returns to. */
export function returnSection(intent: Intent): "accounts" | "apps" {
  return intent.kind === "link" ? "apps" : "accounts";
}

/** The part of `Storage` the flows use; a `Map` stands in for it in tests. */
export type KeyStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** A storage of the browser, or `null` where there is none (server rendering, tests). */
export function browserStore(kind: "session" | "local"): KeyStore | null {
  try {
    return kind === "session" ? globalThis.sessionStorage : globalThis.localStorage;
  } catch {
    // Storage can throw when the browser blocks it.
    return null;
  }
}

/** Reads `key` with `schema`; drops a value that does not parse. */
export function recall<T extends z.ZodType>(
  storage: KeyStore,
  key: string,
  schema: T
): z.output<T> | null {
  const raw = storage.getItem(key);
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Not JSON: dropped below.
  }
  storage.removeItem(key);
  return null;
}

/**
 * What the screens say about a finished sign-in: a pending account (waiting for approval) can ask
 * the administrators with its session `token` at `server`.
 */
export type Outcome = { pending: boolean; server: string; token: string };

/**
 * Finishes a sign-in: claims first-run setup with `setupToken` when given, then adds the account,
 * stores the token of the existing one, or connects the linked app. A pending account (waiting for
 * approval) is kept: it syncs once an administrator approves it. A linked app's account is not: it
 * signs in again then.
 */
export async function complete(
  sync: Sync,
  input: {
    server: string;
    intent: Intent;
    session: SignIn;
    method: "password" | "oidc" | "email";
    username?: string;
    setupToken?: string;
  }
): Promise<Outcome> {
  const { server, intent, session, method, username, setupToken } = input;
  let pending = session.user.pending;
  if (intent.kind !== "again" && setupToken && method !== "password") {
    await claimSetup(server, method, session.token, setupToken);
    pending = false;
  }
  if (intent.kind === "again") {
    await sync.setSecret(intent.account, session.token, server);
  } else if (intent.kind === "link") {
    if (!pending) await sync.links.connect(intent.account, intent.app, server, session.token);
  } else {
    await sync.connectTaskies(
      { name: intent.name || host(server), url: server, order: 0 },
      session.token,
      method === "oidc" ? { method } : username ? { method, username } : undefined
    );
  }
  if (!pending)
    void rememberEmailDevice(server, { ...session, user: { ...session.user, pending } });
  return { pending, server, token: session.token };
}

/** The host of a URL, as a default account name. */
export function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** What a pending account tells the person. */
export const PENDING_NOTICE =
  "Signed in. Your account waits for an administrator of this server to approve it; it syncs once approved.";

/**
 * Unlocks encryption with the export key of a password sign-in that just finished, without a
 * prompt (`docs/e2ee.md`, "Password Slot"). After a rekey (rsauth ADR-017) the password slot is
 * opened with the sign-in's export key and wrapped again with the rekey's. The sign-in stands
 * whatever happens: a failure leaves the account locked, and the unlock screen offers the other
 * ways. Zeroes the export keys.
 */
export async function autoUnlock(
  sync: Sync,
  account: string,
  keys: ExportKeys
): Promise<PasswordUnlock> {
  try {
    if (keys.next) return await sync.rekeyPassword(account, keys.exportKey, keys.next);
    return await sync.unlockPassword(account, keys.exportKey);
  } catch (caught) {
    log("warn", "web.e2ee.password-unlock.failed", {
      error: caught instanceof Error ? caught.name : "unknown",
    });
    return "none";
  } finally {
    wipe(keys);
  }
}
