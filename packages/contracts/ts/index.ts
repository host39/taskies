// Zod schemas for the API contracts. The Rust structs in `packages/contracts/src/` are the source
// of truth: `make contracts` regenerates the types in `ts/generated/`, and each schema below must
// satisfy its generated type, so drift fails `pnpm type-check`.

import type { AcceptedChange } from "@contracts/generated/AcceptedChange";
import type { BackupInfo } from "@contracts/generated/BackupInfo";
import type { BackupOverview } from "@contracts/generated/BackupOverview";
import type { BackupPreview } from "@contracts/generated/BackupPreview";
import type { BackupSettings } from "@contracts/generated/BackupSettings";
import type { ClearRecordsRequest } from "@contracts/generated/ClearRecordsRequest";
import type { ErrorResponse } from "@contracts/generated/ErrorResponse";
import type { FindPersonRequest } from "@contracts/generated/FindPersonRequest";
import type { FoundPerson } from "@contracts/generated/FoundPerson";
import type { HealthResponse } from "@contracts/generated/HealthResponse";
import type { InvitedMember } from "@contracts/generated/InvitedMember";
import type { InviteMemberRequest } from "@contracts/generated/InviteMemberRequest";
import type { ListInventory } from "@contracts/generated/ListInventory";
import type { ListInventoryRecord } from "@contracts/generated/ListInventoryRecord";
import type { ListInvitation } from "@contracts/generated/ListInvitation";
import type { ListMember } from "@contracts/generated/ListMember";
import type { MemberRoleRequest } from "@contracts/generated/MemberRoleRequest";
import type { PairedDeletionTarget } from "@contracts/generated/PairedDeletionTarget";
import type { PairedPlanningFields } from "@contracts/generated/PairedPlanningFields";
import type { PairedTaskCompletion } from "@contracts/generated/PairedTaskCompletion";
import type { PairedTaskCreate } from "@contracts/generated/PairedTaskCreate";
import type { PairedTaskDelete } from "@contracts/generated/PairedTaskDelete";
import type { PairedTaskLink } from "@contracts/generated/PairedTaskLink";
import type { PairedTaskNotes } from "@contracts/generated/PairedTaskNotes";
import type { PairedTaskPlanning } from "@contracts/generated/PairedTaskPlanning";
import type { PairedTaskTitle } from "@contracts/generated/PairedTaskTitle";
import type { PairedTimeSnapshot } from "@contracts/generated/PairedTimeSnapshot";
import type { PushChange } from "@contracts/generated/PushChange";
import type { ReadyResponse } from "@contracts/generated/ReadyResponse";
import type { RecordVersion } from "@contracts/generated/RecordVersion";
import type { RejectedChange } from "@contracts/generated/RejectedChange";
import type { RemovedMember } from "@contracts/generated/RemovedMember";
import type { RemoveMemberRequest } from "@contracts/generated/RemoveMemberRequest";
import type { RestoreRequest } from "@contracts/generated/RestoreRequest";
import type { RestoreResult } from "@contracts/generated/RestoreResult";
import type { RetireProjectRequest } from "@contracts/generated/RetireProjectRequest";
import type { RootResponse } from "@contracts/generated/RootResponse";
import type { SavedKeys } from "@contracts/generated/SavedKeys";
import type { SharedList } from "@contracts/generated/SharedList";
import type { SyncRecord } from "@contracts/generated/SyncRecord";
import type { SyncRequest } from "@contracts/generated/SyncRequest";
import type { SyncResponse } from "@contracts/generated/SyncResponse";
import type { SyncStatus } from "@contracts/generated/SyncStatus";
import type { UploadedAttachment } from "@contracts/generated/UploadedAttachment";
import { z } from "zod";

export type { AcceptedChange } from "@contracts/generated/AcceptedChange";
export type { BackupInfo } from "@contracts/generated/BackupInfo";
export type { BackupOverview } from "@contracts/generated/BackupOverview";
export type { BackupPreview } from "@contracts/generated/BackupPreview";
export type { BackupSettings } from "@contracts/generated/BackupSettings";
export type { CleanListKeysRequest } from "@contracts/generated/CleanListKeysRequest";
export type { ClearRecordsRequest } from "@contracts/generated/ClearRecordsRequest";
export type { DetailsResponse } from "@contracts/generated/DetailsResponse";
export type { ErrorResponse } from "@contracts/generated/ErrorResponse";
export type { FindPersonRequest } from "@contracts/generated/FindPersonRequest";
export type { FoundPerson } from "@contracts/generated/FoundPerson";
export type { HealthResponse } from "@contracts/generated/HealthResponse";
export type { InvitedMember } from "@contracts/generated/InvitedMember";
export type { InviteMemberRequest } from "@contracts/generated/InviteMemberRequest";
export type { ListInventory } from "@contracts/generated/ListInventory";
export type { ListInventoryRecord } from "@contracts/generated/ListInventoryRecord";
export type { ListInvitation } from "@contracts/generated/ListInvitation";
export type { ListMember } from "@contracts/generated/ListMember";
export type { ListResponse } from "@contracts/generated/ListResponse";
export type { MemberRoleRequest } from "@contracts/generated/MemberRoleRequest";
export type { PairedDeletionTarget } from "@contracts/generated/PairedDeletionTarget";
export type { PairedLabelRequest } from "@contracts/generated/PairedLabelRequest";
export type { PairedPlanningFields } from "@contracts/generated/PairedPlanningFields";
export type { PairedTaskCompletion } from "@contracts/generated/PairedTaskCompletion";
export type { PairedTaskCreate } from "@contracts/generated/PairedTaskCreate";
export type { PairedTaskDelete } from "@contracts/generated/PairedTaskDelete";
export type { PairedTaskLink } from "@contracts/generated/PairedTaskLink";
export type { PairedTaskNotes } from "@contracts/generated/PairedTaskNotes";
export type { PairedTaskPlanning } from "@contracts/generated/PairedTaskPlanning";
export type { PairedTaskTitle } from "@contracts/generated/PairedTaskTitle";
export type { PairedTimeRequest } from "@contracts/generated/PairedTimeRequest";
export type { PairedTimeSnapshot } from "@contracts/generated/PairedTimeSnapshot";
export type { PushChange } from "@contracts/generated/PushChange";
export type { ReadyResponse } from "@contracts/generated/ReadyResponse";
export type { RecordVersion } from "@contracts/generated/RecordVersion";
export type { RejectedChange } from "@contracts/generated/RejectedChange";
export type { RemovedMember } from "@contracts/generated/RemovedMember";
export type { RemoveMemberRequest } from "@contracts/generated/RemoveMemberRequest";
export type { RestoreRequest } from "@contracts/generated/RestoreRequest";
export type { RestoreResult } from "@contracts/generated/RestoreResult";
export type { RetireProjectRequest } from "@contracts/generated/RetireProjectRequest";
export type { RootResponse } from "@contracts/generated/RootResponse";
export type { SavedKeys } from "@contracts/generated/SavedKeys";
export type { SharedList } from "@contracts/generated/SharedList";
export type { SyncRecord } from "@contracts/generated/SyncRecord";
export type { SyncRequest } from "@contracts/generated/SyncRequest";
export type { SyncResponse } from "@contracts/generated/SyncResponse";
export type { SyncStatus } from "@contracts/generated/SyncStatus";
export type { UploadedAttachment } from "@contracts/generated/UploadedAttachment";

export const rootResponseSchema = z.object({
  status: z.string(),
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
  /** The password again, before a signed-in account adds its first factor or a sign-in passkey. */
  opaqueConfirm: "/api/auth/opaque/confirm",
  /** A password change of the signed-in account: the current password and the new one. */
  opaquePasswordStart: "/api/auth/opaque/password/start",
  opaquePasswordFinish: "/api/auth/opaque/password/finish",
  /**
   * The same password registered again under the server's current OPAQUE setup, right after a
   * sign-in that answered with a `rekey` grant (rsauth ADR-017).
   */
  opaqueRekeyStart: "/api/auth/opaque/rekey/start",
  opaqueRekeyFinish: "/api/auth/opaque/rekey/finish",
  setup: "/api/auth/setup",
  oidcSession: "/api/auth/oidc/session",
  oidcSetup: "/api/auth/oidc/setup",
  forwardSession: "/api/auth/forward/session",
  forwardSetup: "/api/auth/forward/setup",
  /** The phone apps' OpenID Connect redirect URI, a page that opens the app (Taskies, not rsauth). */
  oidcApp: "/api/oidc/app",
  emailStart: "/api/auth/email/start",
  emailVerify: "/api/auth/email/verify",
  emailSetup: "/api/auth/email/setup",
  /** The signed-in account's own address, to remove it. */
  email: "/api/auth/email",
  /** Mails a code to an address of the signed-in account, and takes it back. */
  emailChange: "/api/auth/email/change",
  emailConfirm: "/api/auth/email/confirm",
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
  /** Passkey sign-in without a username (rsauth ADR-015), while `passkey` is in `AUTH_METHODS`. */
  passkeyBegin: "/api/auth/passkey/begin",
  passkeyFinish: "/api/auth/passkey/finish",
  sync: "/api/v1/sync",
  syncRetire: "/api/v1/sync/retire",
  syncStatus: "/api/v1/sync/status",
  pairedTime: "/api/v1/sync/paired-time",
  pairedLabel: "/api/v1/sync/paired-label",
  records: "/api/v1/records",
  /** People in shared lists (`docs/sync.md`, "Shared Lists"): `{lists}/{listId}/members`. */
  lists: "/api/v1/lists",
  listKeys: "/api/v1/lists/keys",
  listInventory: (group: string) => `/api/v1/list-inventories/${encodeURIComponent(group)}`,
  cleanListKeys: "/api/v1/lists/cleanup-keys",
  invitations: "/api/v1/invitations",
  attachments: "/api/v1/attachments",
  /** Server backups (`docs/backup.md`, "Server Backups"). */
  backups: "/api/v1/backups",
  backupSettings: "/api/v1/backups/settings",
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
] as const;

/** Most changes one sync request may push. */
export const MAX_PUSH = 500;

const seqSchema = z.number().int().nonnegative();

export const pushChangeSchema = z.object({
  createIfMissing: z.boolean().optional(),
  sourceList: z.string().min(1).max(200).optional(),
  kind: z.string(),
  id: z.string().min(1).max(200),
  data: z.json().nullable(),
  updatedAt: z.number().int(),
  base: seqSchema.nullable(),
}) satisfies z.ZodType<PushChange>;

export const pairedTaskTitleSchema = z.strictObject({
  id: z.string().min(1).max(200),
  base: seqSchema.positive(),
  title: z.string(),
  server: z.string().min(1).max(2048),
  remoteId: z.string().min(1).max(200),
}) satisfies z.ZodType<PairedTaskTitle>;

const timeMillis = z.int().min(0).max(253_402_300_799_999);
export const pairedTimeSnapshotSchema = z.strictObject({
  sourceOwner: z.uuid(),
  taskId: z.string().min(1).max(200),
  taskCreatedAt: timeMillis,
  generation: z.int().positive(),
  entries: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(200),
        startedAt: timeMillis,
        endedAt: timeMillis.nullable(),
        pausedAt: timeMillis.nullable(),
        pausedMs: z.int().nonnegative(),
        note: z.string().max(2000),
        createdAt: timeMillis,
        updatedAt: timeMillis,
      })
    )
    .max(250),
}) satisfies z.ZodType<PairedTimeSnapshot>;

const pairedTaskNotesSchema = z.strictObject({
  id: z.string().min(1).max(200),
  base: seqSchema.positive(),
  notes: z.string().max(10_000),
  server: z.string().min(1).max(2048),
  remoteId: z.uuidv7(),
}) satisfies z.ZodType<PairedTaskNotes>;

const pairedTaskCompletionSchema = z.strictObject({
  id: z.string().min(1).max(200),
  base: seqSchema.positive(),
  server: z.string().min(1).max(2048),
  remoteId: z.uuidv7(),
  done: z.boolean(),
}) satisfies z.ZodType<PairedTaskCompletion>;

export const pairedTaskCreateSchema = z.strictObject({
  projectId: z.string().min(1).max(200),
  title: z.string(),
  server: z.string().min(1).max(2048),
  peerUserId: z.uuid(),
  remoteId: z.uuidv7(),
}) satisfies z.ZodType<PairedTaskCreate>;

export const pairedTaskLinkSchema = z.strictObject({
  id: z.string().min(1).max(200),
  base: seqSchema.positive(),
  server: z.string().min(1).max(2048),
  remoteId: z.uuidv7(),
  createdAt: z.int().min(0).max(253_402_300_799_999),
}) satisfies z.ZodType<PairedTaskLink>;

export const planningDateSchema = z.iso.date().refine((value) => !value.startsWith("0000"));

export const pairedPlanningFieldsSchema = z.discriminatedUnion("field", [
  z.strictObject({
    field: z.literal("schedule"),
    start: planningDateSchema.nullable(),
    due: planningDateSchema.nullable(),
  }),
  z.strictObject({
    field: z.literal("priority"),
    priority: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  }),
]) satisfies z.ZodType<PairedPlanningFields>;

export const pairedTaskPlanningSchema = z.strictObject({
  id: z.string().min(1).max(200),
  base: seqSchema.positive(),
  server: z.string().min(1).max(2048),
  remoteId: z.uuidv7(),
  planning: pairedPlanningFieldsSchema,
}) satisfies z.ZodType<PairedTaskPlanning>;

const pairedDeletionTargetSchema = z.strictObject({
  id: z.string().min(1).max(200),
  server: z.string().min(1).max(2048),
  remoteId: z.uuidv7(),
}) satisfies z.ZodType<PairedDeletionTarget>;

const pairedTaskDeleteSchema = z.strictObject({
  target: pairedDeletionTargetSchema,
  base: seqSchema.positive(),
}) satisfies z.ZodType<PairedTaskDelete>;

export const syncRequestSchema = z.object({
  cursor: seqSchema.optional(),
  push: z.array(pushChangeSchema).max(MAX_PUSH).optional(),
  pairedTitle: pairedTaskTitleSchema.optional(),
  pairedNotes: pairedTaskNotesSchema.optional(),
  pairedCompletion: pairedTaskCompletionSchema.optional(),
  pairedCreate: pairedTaskCreateSchema.optional(),
  pairedLink: pairedTaskLinkSchema.optional(),
  pairedPlanning: pairedTaskPlanningSchema.optional(),
  pairedDeletionState: pairedDeletionTargetSchema.optional(),
  pairedDelete: pairedTaskDeleteSchema.optional(),
}) satisfies z.ZodType<SyncRequest>;

/** `POST /api/v1/sync/retire`: atomically remove a verified source project. */
export const retireProjectRequestSchema = z.object({
  cursor: seqSchema.optional(),
  push: z.array(pushChangeSchema).max(MAX_PUSH).optional(),
}) satisfies z.ZodType<RetireProjectRequest>;

export const acceptedChangeSchema = z.object({
  kind: z.string(),
  id: z.string(),
  seq: seqSchema,
  revived: z.boolean().default(false),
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
  code: z.string().optional(),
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
/** What an account may do in a shared list. */
export const listRoleSchema = z.enum(["owner", "editor", "viewer"]);
export type ListRole = z.infer<typeof listRoleSchema>;

export const sharedListSchema = z.object({
  id: z.string(),
  role: listRoleSchema,
  owner: z.string(),
  ownerName: z.string().optional(),
  ownerUsername: z.string().optional(),
  group: z.string().optional(),
  people: z.array(z.string()).optional(),
}) satisfies z.ZodType<SharedList>;

const inventoryVersionSchema = z.string().regex(/^[1-9]\d{0,18}$/);

const listInventoryRecordSchema = z.strictObject({
  kind: z.enum(["projects", "sections", "tasks"]),
  id: z.string().min(1),
  version: inventoryVersionSchema,
  updatedAt: z.number().int().nonnegative(),
  data: z.strictObject({
    list: z.string().min(1),
    group: z.uuid(),
    shared: z.strictObject({ kid: z.string().min(1), sealed: z.string().min(1) }),
  }),
}) satisfies z.ZodType<ListInventoryRecord>;

export const listInventoryBodySchema = detailsResponseSchema(
  z.strictObject({
    group: z.uuid(),
    list: z.string().min(1),
    feed: z.templateLiteral(["taskies-list-v1:", z.uuid()]),
    boundary: inventoryVersionSchema,
    records: z.array(listInventoryRecordSchema).min(1).max(1000),
  }) satisfies z.ZodType<ListInventory>
);

/** `GET /api/v1/lists/{listId}/members` item. */
export const listMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().optional(),
  role: listRoleSchema,
  joined: z.boolean(),
  you: z.boolean(),
}) satisfies z.ZodType<ListMember>;

/** `GET /api/v1/invitations` item. */
export const listInvitationSchema = z.object({
  id: z.string(),
  list: z.string(),
  name: z.string().optional(),
  project: z.unknown().optional(),
  owner: z.string(),
  ownerName: z.string(),
  ownerUsername: z.string().optional(),
  role: listRoleSchema,
}) satisfies z.ZodType<ListInvitation>;

export const findPersonRequestSchema = z.object({
  account: z.string(),
}) satisfies z.ZodType<FindPersonRequest>;

export const foundPersonSchema = z.object({
  id: z.string(),
  name: z.string(),
}) satisfies z.ZodType<FoundPerson>;

export const inviteMemberRequestSchema = z.object({
  id: z.string(),
  account: z.string(),
  role: listRoleSchema,
  keys: z.unknown().optional(),
}) satisfies z.ZodType<InviteMemberRequest>;

export const savedKeysSchema = z.object({
  history: z.string(),
  position: seqSchema,
  revision: seqSchema.optional(),
}) satisfies z.ZodType<SavedKeys>;

export const invitedMemberSchema = z.object({
  member: listMemberSchema,
  keys: savedKeysSchema.optional(),
}) satisfies z.ZodType<InvitedMember>;

export const removeMemberRequestSchema = z.object({
  keys: z.unknown().optional(),
}) satisfies z.ZodType<RemoveMemberRequest>;

export const removedMemberSchema = z.object({
  keys: savedKeysSchema.optional(),
}) satisfies z.ZodType<RemovedMember>;

export const memberRoleRequestSchema = z.object({
  role: listRoleSchema,
}) satisfies z.ZodType<MemberRoleRequest>;

export const syncResponseSchema = z.object({
  cursor: seqSchema,
  accepted: z.array(acceptedChangeSchema),
  rejected: z.array(rejectedChangeSchema),
  pull: z.array(syncRecordSchema),
  more: z.boolean(),
  shares: z.array(sharedListSchema).optional(),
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

const countsSchema = z.record(z.string(), z.number().int().nonnegative());

export const backupSettingsSchema = z.object({
  schedule: z.enum(["off", "daily", "weekly"]),
  minute: z.number().int().min(0).max(1439),
  weekday: z.number().int().min(0).max(6),
  zone: z.string().min(1),
  keep: z.number().int().min(1),
}) satisfies z.ZodType<BackupSettings>;

export const backupInfoSchema = z.object({
  id: z.string(),
  createdAt: z.number().int(),
  size: z.number().int().nonnegative(),
  counts: countsSchema,
  trigger: z.enum(["manual", "scheduled", "restore"]),
  encrypted: z.boolean(),
}) satisfies z.ZodType<BackupInfo>;

/** `GET /api/v1/backups` and `PUT /api/v1/backups/settings`, inside `{ data }`. */
export const backupOverviewSchema = z.object({
  enabled: z.boolean(),
  settings: backupSettingsSchema,
  nextAt: z.number().int().nullable(),
  failedAt: z.number().int().nullable(),
  error: z.string().nullable(),
  maxKeep: z.number().int().positive(),
  backups: z.array(backupInfoSchema),
}) satisfies z.ZodType<BackupOverview>;

/** `GET /api/v1/backups/{id}/preview`, inside `{ data }`. */
export const backupPreviewSchema = z.object({
  backup: backupInfoSchema,
  current: countsSchema,
  keyChanged: z.boolean(),
}) satisfies z.ZodType<BackupPreview>;

export const restoreRequestSchema = z.object({
  confirm: z.boolean(),
}) satisfies z.ZodType<RestoreRequest>;

/** `POST /api/v1/backups/{id}/restore`, inside `{ data }`. */
export const restoreResultSchema = z.object({
  undo: backupInfoSchema,
  written: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
}) satisfies z.ZodType<RestoreResult>;
