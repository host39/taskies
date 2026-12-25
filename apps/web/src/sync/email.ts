// Email sign-in to a Taskies server (rsauth's `email` method): the server mails one challenge with
// a code (typed in the tab that asked) and a link to the web app's `/auth/email` page. The link
// page may open in another tab, so the server and the account the sign-in is for wait in
// localStorage: never the code, the link's token, or a setup token. The page posts the token only
// to a server this browser asked for a mail, after matching the link's server to the request.

import { type Intent, intentSchema, type KeyStore, recall } from "@web/sync/signin";
import { z } from "zod";

/** The localStorage key of the sign-in waiting for its link. */
export const EMAIL_KEY = "taskies.email-sign-in";

const waitingSchema = z.object({
  server: z.string(),
  email: z.string(),
  intent: intentSchema,
  /** A first run: the setup token is typed with the code, so the link cannot finish it. */
  setup: z.boolean(),
  expiresAt: z.number(),
});

export type Waiting = z.output<typeof waitingSchema>;

/** Remembers a sign-in that waits for its mail, for `ttl` seconds. */
export function remember(
  storage: KeyStore,
  input: { server: string; email: string; intent: Intent; setup: boolean },
  ttl: number,
  now = Date.now()
): void {
  const waiting: Waiting = { ...input, expiresAt: now + ttl * 1000 };
  storage.setItem(EMAIL_KEY, JSON.stringify(waiting));
}

/** The sign-in that waits for its link; `null` when there is none or it expired. */
export function waiting(storage: KeyStore, now = Date.now()): Waiting | null {
  const found = recall(storage, EMAIL_KEY, waitingSchema);
  if (found && found.expiresAt <= now) {
    storage.removeItem(EMAIL_KEY);
    return null;
  }
  return found;
}

export function forget(storage: KeyStore): void {
  storage.removeItem(EMAIL_KEY);
}

/**
 * The link's token from the address bar fragment (`#token=...`), which never reaches a server.
 * `null` when the fragment holds none.
 */
export function linkToken(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token");
  return token && /^[A-Za-z0-9_-]{20,200}$/.test(token) ? token : null;
}

/** Captures the sender and token before the page removes them from the address bar. */
export function mailLink(location: Pick<Location, "hash" | "search" | "origin">) {
  const sources = new URLSearchParams(location.search).getAll("server");
  return {
    token: linkToken(location.hash),
    server: sources.length > 1 ? null : (sources[0] ?? location.origin),
  };
}

export function sameMailServer(waiting: string, sender: string | null): boolean {
  try {
    return new URL(waiting).origin === sender;
  } catch {
    return false;
  }
}

/** An address shown masked (`j***@example.com`), as the server logs it. */
export function masked(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return email;
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}
