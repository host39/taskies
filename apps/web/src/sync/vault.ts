// The account's key vault on a Taskies server (rsauth, mounted at `/api/auth/vault`;
// `docs/e2ee.md`, "Key Vault"). It reads the header and sends what `@taskies/wasm/crypto` makes;
// the server never sees the key. Change, rotate and disable bodies hold the proof of key possession, so
// nothing here logs a body.

import { errorResponseSchema } from "@taskies/contracts";
import type {
  NewVault,
  RetiredKey,
  VaultChange,
  VaultDisable,
  VaultHeader,
  VaultRotation,
} from "@taskies/wasm/crypto";
import { baseUrl } from "@web/sync/auth";
import { type Fetch, SyncError, type Vault, type VaultInput } from "@web/sync/types";
import { z } from "zod";

/** The vault's routes (rsauth's, under the app's `/api/auth`). */
export const VAULT = "/api/auth/vault";

// Loose objects: every field passes through as the server sent it, since the seal covers the
// slots' fields and a check must see them unchanged. Timestamps are not sealed.
const slotSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  scheme: z.string(),
  label: z.string(),
  wrap: z.string(),
});

const headerSchema = z.object({
  data: z.looseObject({
    scheme: z.string(),
    kid: z.string(),
    epoch: z.number().int(),
    verifier: z.string(),
    seal: z.string(),
    slots: z.array(slotSchema),
  }),
});

const retiredSchema = z.object({
  items: z.array(
    z.object({
      kid: z.string(),
      epoch: z.number().int(),
      nextKid: z.string().optional(),
      seal: z.string(),
      wrap: z.string().optional(),
    })
  ),
});

const nextSchema = z.object({ data: z.object({ epoch: z.number().int().min(1) }) });

/** A refused vault request, with the server's error `code` (`REAUTH_REQUIRED`, ...). */
export class VaultFailure extends SyncError {
  constructor(
    message: string,
    status: SyncError["status"],
    readonly code?: string,
    retryAfter?: number
  ) {
    super(message, status, retryAfter);
    this.name = "VaultFailure";
  }
}

/** True when a vault request failed with that error code. */
export function refused(error: unknown, code: string): boolean {
  return error instanceof VaultFailure && error.code === code;
}

/** A failed answer: signed out on 401 unless the server asks for a fresh sign-in. */
async function failure(response: Response): Promise<VaultFailure> {
  const json: unknown = await response.json().catch(() => undefined);
  const body = errorResponseSchema.safeParse(json).data;
  const text = body?.error ?? `The server answered ${response.status}.`;
  const code = body?.code;
  if (response.status === 401 && code !== "REAUTH_REQUIRED") {
    return new VaultFailure("Your session ended. Sign in again.", "signedOut", code);
  }
  if (response.status === 429) {
    const header = Number(response.headers.get("retry-after"));
    const detail = body?.details?.retryAfterSecs;
    const seconds = typeof detail === "number" ? detail : header > 0 ? header : 60;
    return new VaultFailure(text, "error", code, seconds * 1000);
  }
  return new VaultFailure(text, "error", code);
}

/** The header of a vault answer. */
async function header(response: Response): Promise<VaultHeader> {
  const json: unknown = await response.json().catch(() => undefined);
  const parsed = headerSchema.safeParse(json);
  if (!parsed.success) {
    throw new SyncError("The server sent an answer this app does not understand.", "error");
  }
  return parsed.data.data as unknown as VaultHeader;
}

/** `/api/auth/vault` of a Taskies server. */
export class TaskiesVault implements Vault {
  constructor(private readonly fetcher: Fetch) {}

  private async send(
    { account, secret }: VaultInput,
    path: string,
    method: string,
    body?: unknown
  ): Promise<Response> {
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const headers: Record<string, string> = {
      authorization: `Bearer ${secret}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    try {
      return await this.fetcher(`${baseUrl(account.url)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new SyncError("The server cannot be reached.", "offline");
    }
  }

  async get(input: VaultInput): Promise<VaultHeader | undefined> {
    const response = await this.send(input, VAULT, "GET");
    // `VAULT_MISSING`, or a server without the vault: either way there is none.
    if (response.status === 404) return undefined;
    if (!response.ok) throw await failure(response);
    return header(response);
  }

  async retired(input: VaultInput): Promise<RetiredKey[]> {
    const response = await this.send(input, `${VAULT}/retired`, "GET");
    if (!response.ok) throw await failure(response);
    const parsed = retiredSchema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) {
      throw new SyncError("The server sent an answer this app does not understand.", "error");
    }
    return parsed.data.items;
  }

  async next(input: VaultInput): Promise<number> {
    const response = await this.send(input, `${VAULT}/next`, "GET");
    if (!response.ok) throw await failure(response);
    const json: unknown = await response.json().catch(() => undefined);
    const parsed = nextSchema.safeParse(json);
    if (!parsed.success) {
      throw new SyncError("The server sent an answer this app does not understand.", "error");
    }
    return parsed.data.data.epoch;
  }

  async create(input: VaultInput, vault: NewVault): Promise<VaultHeader> {
    const response = await this.send(input, VAULT, "POST", vault);
    if (!response.ok) throw await failure(response);
    return header(response);
  }

  async change(input: VaultInput, change: VaultChange): Promise<VaultHeader> {
    const response = await this.send(input, VAULT, "PATCH", change);
    if (!response.ok) throw await failure(response);
    return header(response);
  }

  async rotate(input: VaultInput, rotation: VaultRotation): Promise<VaultHeader> {
    const response = await this.send(input, `${VAULT}/rotate`, "POST", rotation);
    if (!response.ok) throw await failure(response);
    return header(response);
  }

  async disable(input: VaultInput, request: VaultDisable): Promise<void> {
    const response = await this.send(input, `${VAULT}/disable`, "POST", request);
    if (!response.ok) throw await failure(response);
  }

  async used(input: VaultInput, slot: string): Promise<void> {
    const response = await this.send(
      input,
      `${VAULT}/slots/${encodeURIComponent(slot)}/used`,
      "POST"
    );
    if (!response.ok) throw await failure(response);
  }
}
