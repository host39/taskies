// Device-only account identity stays beside the session, independent of the sync cursor.

import { AuthError, baseUrl, signedInUser } from "@web/sync/auth";
import { z } from "zod";

export const identityKey = (account: string) => `identity:taskies:${account}`;

const identitySchema = z.object({
  server: z.string().min(1),
  subject: z.string().min(1),
  name: z.string().min(1),
});

export type Identity = z.infer<typeof identitySchema>;

export function readIdentity(stored: string | undefined): Identity | undefined {
  if (!stored) return undefined;
  try {
    return identitySchema.safeParse(JSON.parse(stored)).data;
  } catch {
    return undefined;
  }
}

/** The signed-in person at the server that issued a session. */
export async function accountIdentity(server: string, token: string): Promise<Identity> {
  const { id, username, displayName } = await signedInUser(server, token);
  return { server: baseUrl(server), subject: id, name: displayName || username || id };
}

/** A legacy session can confirm the saved identity only while it is still accepted. */
export async function priorIdentity(
  server: string,
  token: string | undefined
): Promise<Identity | undefined> {
  if (!token) return undefined;
  try {
    return await accountIdentity(server, token);
  } catch (error) {
    if (error instanceof AuthError && error.status === 401) return undefined;
    throw error;
  }
}

export class OriginalAccountRequired extends Error {
  constructor(account: string, name?: string) {
    super(
      name
        ? `Sign in as ${name} to reconnect “${account}”.`
        : `Taskies couldn’t verify the original sign-in for “${account}”. Its saved tasks and pending changes are still on this device.`
    );
    this.name = "OriginalAccountRequired";
  }
}
