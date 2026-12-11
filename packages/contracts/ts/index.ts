// Zod schemas for the API contracts. The Rust structs in `packages/contracts/src/` are the source
// of truth: `make contracts` regenerates the types in `ts/generated/`, and each schema below must
// satisfy its generated type, so drift fails `make type-check`.

import type { AcceptedChange } from "@contracts/generated/AcceptedChange";
import type { ClearRecordsRequest } from "@contracts/generated/ClearRecordsRequest";
import type { ErrorResponse } from "@contracts/generated/ErrorResponse";
import type { HealthResponse } from "@contracts/generated/HealthResponse";
import type { PushChange } from "@contracts/generated/PushChange";
import type { ReadyResponse } from "@contracts/generated/ReadyResponse";
import type { RecordVersion } from "@contracts/generated/RecordVersion";
import type { RejectedChange } from "@contracts/generated/RejectedChange";
import type { RootResponse } from "@contracts/generated/RootResponse";
import type { SyncRecord } from "@contracts/generated/SyncRecord";
import type { SyncRequest } from "@contracts/generated/SyncRequest";
import type { SyncResponse } from "@contracts/generated/SyncResponse";
import type { SyncStatus } from "@contracts/generated/SyncStatus";
import type { UploadedAttachment } from "@contracts/generated/UploadedAttachment";
import { z } from "zod";

export type { AcceptedChange } from "@contracts/generated/AcceptedChange";
export type { ClearRecordsRequest } from "@contracts/generated/ClearRecordsRequest";
export type { DetailsResponse } from "@contracts/generated/DetailsResponse";
export type { ErrorResponse } from "@contracts/generated/ErrorResponse";
export type { HealthResponse } from "@contracts/generated/HealthResponse";
export type { ListResponse } from "@contracts/generated/ListResponse";
export type { PushChange } from "@contracts/generated/PushChange";
export type { ReadyResponse } from "@contracts/generated/ReadyResponse";
export type { RecordVersion } from "@contracts/generated/RecordVersion";
export type { RejectedChange } from "@contracts/generated/RejectedChange";
export type { RootResponse } from "@contracts/generated/RootResponse";
export type { SyncRecord } from "@contracts/generated/SyncRecord";
export type { SyncRequest } from "@contracts/generated/SyncRequest";
export type { SyncResponse } from "@contracts/generated/SyncResponse";
export type { SyncStatus } from "@contracts/generated/SyncStatus";
export type { UploadedAttachment } from "@contracts/generated/UploadedAttachment";

export const REQUEST_ID_HEADER = "X-Request-Id";

export const rootResponseSchema = z.object({
  status: z.string(),
  environment: z.string(),
}) satisfies z.ZodType<RootResponse>;

export const healthResponseSchema = z.object({
  status: z.string(),
}) satisfies z.ZodType<HealthResponse>;

export const readyResponseSchema = z.object({
  status: z.string(),
  database: z.string(),
}) satisfies z.ZodType<ReadyResponse>;

export const errorResponseSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  field: z.string().optional(),
  details: z.record(z.string(), z.json()).optional(),
  requestId: z.string().optional(),
}) satisfies z.ZodType<ErrorResponse>;

/** `{ items, total }` list envelope around `item`. */
export function listResponseSchema<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    total: z.number().int().nonnegative(),
  });
}

/** `{ data }` details envelope around `data`. Pass `schema.nullable()` when absence is valid. */
export function detailsResponseSchema<T extends z.ZodType>(data: T) {
  return z.object({ data });
}

/** Taskies API routes (`docs/sync.md`). The auth routes are rsauth's, mounted at `/api/auth`. */
export const apiRoutes = {
  health: "/api/health",
  logout: "/api/auth/logout",
  me: "/api/auth/me",
  /** Password sign-in and sign-up over OPAQUE (rsauth ADR-011): two round trips each. */
  opaqueLoginStart: "/api/auth/opaque/login/start",
  opaqueLoginFinish: "/api/auth/opaque/login/finish",
  opaqueRegisterStart: "/api/auth/opaque/register/start",
  opaqueRegisterFinish: "/api/auth/opaque/register/finish",
  setup: "/api/auth/setup",
  oidcSession: "/api/auth/oidc/session",
  oidcSetup: "/api/auth/oidc/setup",
  emailStart: "/api/auth/email/start",
  emailVerify: "/api/auth/email/verify",
  emailSetup: "/api/auth/email/setup",
  /** Password recovery by email (rsauth ADR-013); the new password is an OPAQUE enrollment. */
  passwordForgot: "/api/auth/password/forgot",
  passwordReset: "/api/auth/password/reset",
  opaqueEnrollStart: "/api/auth/opaque/enroll/start",
  opaqueEnrollFinish: "/api/auth/opaque/enroll/finish",
  /** Self-signup with administrator approval (rsauth ADR-014). */
  signup: "/api/auth/signup",
  signupReview: "/api/auth/signup/review",
  signupDecide: "/api/auth/signup/decide",
  /** The second sign-in step (rsauth two-factor authentication), each with the challenge. */
  mfaVerify: "/api/auth/mfa/verify",
  totpBegin: "/api/auth/mfa/totp/begin",
  totpConfirm: "/api/auth/mfa/totp/confirm",
  webauthnBegin: "/api/auth/mfa/webauthn/begin",
  webauthnFinish: "/api/auth/mfa/webauthn/finish",
  /** Managing the factors of a signed-in account; the changes need a step-up and a fresh factor. */
  mfaStepUp: "/api/auth/mfa/step-up",
  totp: "/api/auth/mfa/totp",
  recoveryCodes: "/api/auth/mfa/recovery-codes",
  webauthnStepUpBegin: "/api/auth/mfa/step-up/webauthn/begin",
  webauthnRegisterBegin: "/api/auth/mfa/webauthn/register/begin",
  webauthnRegisterFinish: "/api/auth/mfa/webauthn/register/finish",
  passkeys: "/api/auth/mfa/webauthn",
  sync: "/api/v1/sync",
  syncStatus: "/api/v1/sync/status",
  records: "/api/v1/records",
  attachments: "/api/v1/attachments",
} as const;

/** The header with the SHA-256 of an uploaded attachment file (hexadecimal). */
export const CHECKSUM_HEADER = "X-Content-SHA256";

/** Record kinds the Taskies API stores. */
export const SYNC_KINDS = [
  "projects",
  "sections",
  "labels",
  "tasks",
  "filters",
  "views",
  "settings",
  "timeEntries",
  "attachments",
  "keyring",
] as const;

/** Most changes one sync request may push. */
export const MAX_PUSH = 500;

const seqSchema = z.number().int().nonnegative();

export const pushChangeSchema = z.object({
  kind: z.string(),
  id: z.string().min(1).max(200),
  data: z.json().nullable(),
  updatedAt: z.number().int(),
  base: seqSchema.nullable(),
}) satisfies z.ZodType<PushChange>;

export const syncRequestSchema = z.object({
  cursor: seqSchema.optional(),
  push: z.array(pushChangeSchema).max(MAX_PUSH).optional(),
}) satisfies z.ZodType<SyncRequest>;

export const acceptedChangeSchema = z.object({
  kind: z.string(),
  id: z.string(),
  seq: seqSchema,
}) satisfies z.ZodType<AcceptedChange>;

export const recordVersionSchema = z.object({
  data: z.json().nullable(),
  seq: seqSchema,
  updatedAt: z.number().int(),
}) satisfies z.ZodType<RecordVersion>;

export const rejectedChangeSchema = z.object({
  kind: z.string(),
  id: z.string(),
  reason: z.string(),
  message: z.string().optional(),
  current: recordVersionSchema.optional(),
}) satisfies z.ZodType<RejectedChange>;

export const syncRecordSchema = z.object({
  kind: z.string(),
  id: z.string(),
  data: z.json().nullable(),
  seq: seqSchema,
  updatedAt: z.number().int(),
}) satisfies z.ZodType<SyncRecord>;

/** `POST /api/v1/sync`: not wrapped in `{ data }` (`docs/sync.md`). */
export const syncResponseSchema = z.object({
  cursor: seqSchema,
  accepted: z.array(acceptedChangeSchema),
  rejected: z.array(rejectedChangeSchema),
  pull: z.array(syncRecordSchema),
  more: z.boolean(),
}) satisfies z.ZodType<SyncResponse>;

/** `GET /api/v1/sync/status`, inside `{ data }`. */
export const syncStatusSchema = z.object({
  seq: seqSchema,
  counts: z.record(z.string(), z.number().int().nonnegative()),
}) satisfies z.ZodType<SyncStatus>;

export const clearRecordsRequestSchema = z.object({
  confirm: z.boolean(),
}) satisfies z.ZodType<ClearRecordsRequest>;

/** `PUT /api/v1/attachments/{id}`, inside `{ data }`. */
export const uploadedAttachmentSchema = z.object({
  id: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string(),
}) satisfies z.ZodType<UploadedAttachment>;
