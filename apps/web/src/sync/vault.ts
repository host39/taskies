// The account's key vault on a Taskies server (rsauth, mounted at `/api/auth/vault`;
// `docs/e2ee.md`, "Key Vault"). It reads the header and sends what `@taskies/wasm/crypto` makes.
// Change and rotate bodies hold the proof of key possession, so nothing here logs a body.

import {
  type ApproveVaultTransferRequest,
  authRoutes,
  type VaultTransferOffer,
  vaultRetiredListBodySchema,
  vaultRetiredPageSize,
  vaultTransferBodySchema,
  vaultTransferOfferBodySchema,
} from "@rsauth/contracts";
import { errorResponseSchema } from "@taskies/contracts";
import type {
  NewVault,
  RetiredKey,
  VaultChange,
  VaultHeader,
  VaultRotation,
} from "@taskies/wasm/crypto";
import { baseUrl } from "@web/sync/auth";
import { accountRequest } from "@web/sync/request";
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
  // The server's slot has no wrap of its own: its copy of the key is kept apart.
  wrap: z.string().optional(),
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

const nextSchema = z.object({ data: z.object({ epoch: z.number().int().min(1) }) });
const encryptionPolicy = z.object({ data: z.object({ endToEndByDefault: z.boolean() }) });
const serverSchema = z.object({ data: z.object({ publicKey: z.string() }) });
const openedSchema = z.object({ data: z.object({ kid: z.string(), sealed: z.string() }) });

/** A refused vault request, with the server's error `code` (`REAUTH_REQUIRED`, ...). */
export class VaultFailure extends SyncError {
  constructor(
    message: string,
    status: SyncError["status"],
    readonly code?: string,
    retryAfter?: number,
    readonly httpStatus?: number
  ) {
    super(message, status, retryAfter);
    this.name = "VaultFailure";
  }
}

/** True when a vault request failed with that error code. */
export function refused(error: unknown, code: string): boolean {
  return error instanceof VaultFailure && error.code === code;
}

/** `401` answers that ask for more proof of a session that still works. */
const PROOFS = new Set(["REAUTH_REQUIRED", "STEP_UP_REQUIRED", "MFA_ENROLLMENT_REQUIRED"]);

/** A failed answer: signed out on 401 unless the server asks for a fresh sign-in or factor. */
async function failure(response: Response): Promise<VaultFailure> {
  const json: unknown = await response.json().catch(() => undefined);
  const body = errorResponseSchema.safeParse(json).data;
  const text = body?.error ?? `The server answered ${response.status}.`;
  const code = body?.code;
  if (response.status === 401 && !PROOFS.has(code ?? "")) {
    return new VaultFailure("Your session ended. Sign in again.", "signedOut", code);
  }
  if (response.status === 429 || code === "VAULT_TRANSFER_PENDING") {
    const header = Number(response.headers.get("retry-after"));
    const detail = body?.details?.retryAfterSecs;
    const seconds =
      typeof detail === "number" && Number.isFinite(detail) && detail > 0
        ? detail
        : Number.isFinite(header) && header > 0
          ? header
          : 60;
    return new VaultFailure(text, "error", code, seconds * 1000, response.status);
  }
  return new VaultFailure(text, "error", code, undefined, response.status);
}

/** The checked JSON of an answer. */
export async function parsed<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok) throw await failure(response);
  const result = schema.safeParse(await response.json().catch(() => undefined));
  if (result.success) return result.data;
  throw new SyncError("The server sent an answer this app does not understand.", "error");
}

/** Checks an answer that says nothing. */
export async function told(response: Response): Promise<void> {
  if (!response.ok) throw await failure(response);
}

/** The header of a vault answer. */
async function header(response: Response): Promise<VaultHeader> {
  return (await parsed(response, headerSchema)).data as unknown as VaultHeader;
}

/** Requests to rsauth's routes with the account's session. */
export class AuthRoutes {
  constructor(private readonly fetcher: Fetch) {}

  protected async send(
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
      return await accountRequest(this.fetcher, `${baseUrl(account.url)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new SyncError("The server cannot be reached.", "offline");
    }
  }

  /** Sends a request whose answer says nothing. */
  protected async tell(input: VaultInput, path: string, method: string, body?: unknown) {
    await told(await this.send(input, path, method, body));
  }
}

/** `/api/auth/vault` of a Taskies server. */
export class TaskiesVault extends AuthRoutes implements Vault {
  async endToEndByDefault(input: VaultInput): Promise<boolean> {
    const response = await this.send(input, `/api${authRoutes.setup}`, "GET");
    return (await parsed(response, encryptionPolicy)).data.endToEndByDefault;
  }

  async get(input: VaultInput): Promise<VaultHeader | undefined> {
    const response = await this.send(input, VAULT, "GET");
    // `VAULT_MISSING`, or a server without the vault: either way there is none.
    if (response.status === 404) return undefined;
    return header(response);
  }

  async retired(input: VaultInput): Promise<RetiredKey[]> {
    const keys: RetiredKey[] = [];
    let lastEpoch = 0;
    for (;;) {
      const query = lastEpoch === 0 ? "" : `?after=${lastEpoch}`;
      const response = await this.send(input, `${VAULT}/retired${query}`, "GET");
      const { items } = await parsed(response, vaultRetiredListBodySchema);
      for (const key of items) {
        if (key.epoch <= lastEpoch) {
          throw new SyncError("The server repeated retired encryption keys.", "error");
        }
        lastEpoch = key.epoch;
        keys.push(key);
      }
      if (items.length < vaultRetiredPageSize) return keys;
    }
  }

  async next(input: VaultInput): Promise<number> {
    const response = await this.send(input, `${VAULT}/next`, "GET");
    return (await parsed(response, nextSchema)).data.epoch;
  }

  async create(input: VaultInput, vault: NewVault): Promise<VaultHeader> {
    const response = await this.send(input, VAULT, "POST", vault);
    return header(response);
  }

  async change(input: VaultInput, change: VaultChange): Promise<VaultHeader> {
    const response = await this.send(input, VAULT, "PATCH", change);
    return header(response);
  }

  async rotate(input: VaultInput, rotation: VaultRotation): Promise<VaultHeader> {
    const response = await this.send(input, `${VAULT}/rotate`, "POST", rotation);
    return header(response);
  }

  /** The server's public key, for the copy of the data key it keeps. */
  async serverKey(input: VaultInput): Promise<string> {
    const response = await this.send(input, `${VAULT}/server`, "GET");
    return (await parsed(response, serverSchema)).data.publicKey;
  }

  /** Gives the server its copy of the key again, after it lost it. */
  async restoreServerKey(
    input: VaultInput,
    body: { epoch: number; proof: string; serverKey: string }
  ): Promise<void> {
    await this.tell(input, `${VAULT}/server`, "PUT", body);
  }

  /**
   * The server's copy of the data key, sealed to `deviceKey`. Refused (`VAULT_CLOSED`,
   * `SERVER_KEY_LOST`) when the server cannot open the account.
   */
  async open(input: VaultInput, deviceKey: string): Promise<string> {
    const response = await this.send(input, `${VAULT}/open`, "POST", { deviceKey });
    return (await parsed(response, openedSchema)).data.sealed;
  }

  /** Deletes everything stored under the key `kid`, for somebody who cannot unlock it. */
  async startOver(input: VaultInput, kid: string): Promise<void> {
    await this.tell(input, `${VAULT}/start-over`, "POST", { kid });
  }

  async startTransfer(input: VaultInput, offer: VaultTransferOffer): Promise<void> {
    await this.tell(input, `/api${authRoutes.vaultTransfer}`, "POST", offer);
  }

  async transferOffer(input: VaultInput, requestId: string): Promise<VaultTransferOffer> {
    const response = await this.send(input, `/api${authRoutes.vaultTransferOffer}`, "POST", {
      requestId,
    });
    return (await parsed(response, vaultTransferOfferBodySchema)).data;
  }

  async approveTransfer(input: VaultInput, approval: ApproveVaultTransferRequest): Promise<void> {
    await this.tell(input, `/api${authRoutes.approveVaultTransfer}`, "POST", approval);
  }

  async collectTransfer(input: VaultInput, requestId: string): Promise<string | null> {
    const response = await this.send(input, `/api${authRoutes.collectVaultTransfer}`, "POST", {
      requestId,
    });
    return (await parsed(response, vaultTransferBodySchema)).data.sealed;
  }

  async used(input: VaultInput, slot: string): Promise<void> {
    await this.tell(input, `${VAULT}/slots/${encodeURIComponent(slot)}/used`, "POST");
  }
}
