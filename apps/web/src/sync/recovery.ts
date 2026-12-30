// Password recovery by email (rsauth ADR-013): the server mails a code (typed in the tab that
// asked) and a link to the web app's `/auth/recover` page. The link page may open in another tab,
// so the server and the address the recovery is for wait in localStorage: never the code or the
// link's token. Without a stored request, only an explicit same-origin web link is eligible.

import type { EnrollmentResponse } from "@rsauth/contracts";
import { checkNewPassword, enroll, resetPassword, setupStatus } from "@web/sync/auth";
import { type KeyStore, recall } from "@web/sync/signin";
import type { Fetch } from "@web/sync/types";
import { z } from "zod";

/** The localStorage key of the recovery waiting for its link. */
export const RECOVERY_KEY = "taskies.password-recovery";

const waitingSchema = z.object({
  server: z.string(),
  email: z.string(),
  expiresAt: z.number(),
});

export type Waiting = z.output<typeof waitingSchema>;

/** Remembers a recovery that waits for its mail, for `ttl` seconds. */
export function remember(
  storage: KeyStore,
  input: { server: string; email: string },
  ttl: number,
  now = Date.now()
): void {
  const waiting: Waiting = { ...input, expiresAt: now + ttl * 1000 };
  storage.setItem(RECOVERY_KEY, JSON.stringify(waiting));
}

/** The recovery that waits for its link; `null` when there is none or it expired. */
export function waiting(storage: KeyStore, now = Date.now()): Waiting | null {
  const found = recall(storage, RECOVERY_KEY, waitingSchema);
  if (found && found.expiresAt <= now) {
    storage.removeItem(RECOVERY_KEY);
    return null;
  }
  return found;
}

export function forget(storage: KeyStore): void {
  storage.removeItem(RECOVERY_KEY);
}

export type RecoveryEnrollment = Pick<EnrollmentResponse, "enrollment" | "passkeysEnded">;

export async function finishRecovery(
  server: string,
  redeemed: RecoveryEnrollment,
  password: string,
  fetcher?: Fetch,
  passwordMinLength?: number
) {
  const set = await enroll(server, redeemed.enrollment, password, fetcher, passwordMinLength);
  // The two counts come from separate revocations. The finish reports current access.
  return { ...set, passkeysEnded: redeemed.passkeysEnded + set.passkeysEnded };
}

/**
 * Redeems the link's token and sets the new password in one go: every session of the account
 * ends. The token works once, so the enrollment it returns is kept in `held`: when setting the
 * password fails (a lost connection), the next call sets it without the token. Returns the
 * username to sign in with and what the new password ended.
 */
export async function recover(
  server: string,
  token: string,
  password: string,
  held: { redeemed?: RecoveryEnrollment },
  fetcher?: Fetch,
  passwordMinLength?: number
) {
  const minimum = passwordMinLength ?? (await setupStatus(server, fetcher)).passwordMinLength;
  checkNewPassword(password, minimum);
  held.redeemed ??= await resetPassword(server, { token }, fetcher);
  const set = await finishRecovery(server, held.redeemed, password, fetcher, minimum);
  delete held.redeemed;
  return set;
}
