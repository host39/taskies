import { call as callAuth, passwordResetFailure } from "@web/sync/auth";
import type { Fetch } from "@web/sync/types";
import { z } from "zod";

const root = "/api/admin/users";
export const ADMIN_PAGE_SIZE = 25;

const accountSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  displayName: z.string(),
  role: z.string().min(1),
  disabled: z.boolean(),
  pending: z.boolean(),
  email: z.string().optional(),
  lockedUntil: z.string().optional(),
});

const selfSchema = z.object({ data: accountSchema });
const pageSchema = z.object({
  items: z.array(accountSchema),
  total: z.number().int().nonnegative(),
});
const enrollmentSchema = z.object({
  data: z.object({ enrollment: z.string().min(1), expiresAt: z.string(), user: accountSchema }),
});

export type AdminAccount = z.output<typeof accountSchema>;
export type AdminEnrollment = z.output<typeof enrollmentSchema>["data"];
export type AdminAction =
  "approve" | "disable" | "enable" | "unlock" | "removeEmail" | "resetFactors" | "delete";

export function adminClient(url: string, token: string, fetcher?: Fetch) {
  const options = { token, fetcher };
  const path = (id: string) => `${root}/${encodeURIComponent(id)}`;
  return {
    self: async () => (await callAuth(selfSchema, url, "/api/auth/me", options)).data,
    list: (offset: number) =>
      callAuth(pageSchema, url, `${root}?offset=${offset}&limit=${ADMIN_PAGE_SIZE}`, options),
    change(id: string, action: AdminAction) {
      switch (action) {
        case "approve":
        case "unlock":
          return callAuth(z.unknown(), url, `${path(id)}/${action}`, {
            ...options,
            method: "POST",
          });
        case "resetFactors":
          return callAuth(z.unknown(), url, `${path(id)}/mfa`, { ...options, method: "DELETE" });
        case "delete":
          return callAuth(z.unknown(), url, path(id), { ...options, method: "DELETE" });
        default:
          return callAuth(z.unknown(), url, path(id), {
            ...options,
            method: "PATCH",
            body:
              action === "removeEmail" ? { removeEmail: true } : { disabled: action === "disable" },
          });
      }
    },
    invite: async (username: string, displayName: string) =>
      (
        await callAuth(enrollmentSchema, url, `${root}/invite`, {
          ...options,
          method: "POST",
          body: { username: username.trim(), displayName: displayName.trim(), role: "user" },
        })
      ).data,
    resetPassword: async (id: string) =>
      (
        await callAuth(enrollmentSchema, url, `${path(id)}/enroll`, {
          ...options,
          method: "POST",
        }).catch((caught) => passwordResetFailure(caught, url, fetcher, "administrator"))
      ).data,
  };
}

export function canManage(account: AdminAccount): boolean {
  return account.role === "administrator" && !account.disabled && !account.pending;
}

export function adminAccountState(account: AdminAccount, now = Date.now()): string {
  if (account.disabled) return "Disabled";
  if (account.pending) return "Pending Approval";
  if (account.lockedUntil && Date.parse(account.lockedUntil) > now) return "Locked";
  return "Active";
}

/** Reads a one-use password setup link without fetching or persisting either field. */
export function readEnrollment(hash: string): { server: string; token: string } | null {
  const values = new URLSearchParams(hash.replace(/^#/, ""));
  const token = values.get("token");
  const server = values.get("server");
  if (!token || !server || token.length > 2048) return null;
  try {
    const url = new URL(server);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return { server: url.href.replace(/\/+$/, ""), token };
  } catch {
    return null;
  }
}
