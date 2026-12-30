// Device-only account identity stays beside the session, independent of the sync cursor.

import { baseUrl, signedInUser } from "@web/sync/auth";
import { z } from "zod";

export const identityKey = (account: string) => `identity:taskies:${account}`;

const identitySchema = z.object({
  server: z.string().min(1),
  subject: z.string().min(1),
  name: z.string().min(1),
  vaultName: z.string().min(1).optional(),
});

export type Identity = z.infer<typeof identitySchema>;

export type VaultSignIn =
  { method: "password" | "email"; username: string } | { method: "oidc" | "passkey" | "forward" };

export function vaultAccountName(name: string, signIn?: VaultSignIn): string {
  const place =
    signIn && "username" in signIn ? signIn.username : `${signIn?.method ?? "account"}:${name}`;
  return place.trim().toLowerCase();
}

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
