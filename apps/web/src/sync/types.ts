// The contract between the sync engine and its adapters (`docs/sync.md`, "Client Engine").
// An adapter talks to one kind of backend; the engine owns the outbox, the store and the
// schedule, so adapters stay free of IndexedDB and React.

import type { ApproveVaultTransferRequest, VaultTransferOffer } from "@rsauth/contracts";
import type { Account, Attachment } from "@taskies/wasm";
import type {
  Access,
  Envelope,
  Memory,
  NewVault,
  RetiredKey,
  VaultChange,
  VaultHeader,
  VaultKeys,
  VaultRotation,
} from "@taskies/wasm/crypto";
import type { Change, OutboxEntry, Snapshot, SyncMeta } from "@web/store/types";
import type { Groups, SharingStatus } from "@web/sync/groups";

/** What the UI shows for an account. */
export type Status = "synced" | "syncing" | "offline" | "error" | "signedOut" | "locked";

/** An account's data key for end-to-end encryption (`docs/e2ee.md`), held after unlock. */
export type DataKey = VaultKeys;

/** How many records were written back in the current form, of how many. */
export type Progress = { done: number; total: number };

export type AccountStatus = {
  sharing?: SharingStatus;
  status: Status;
  /** The device could not open the saved credentials. This is separate from the account vault. */
  credentialsLocked?: boolean;
  encryptionSetup?: boolean;
  /** Why the last run failed, or what it skipped (rejected changes). */
  message?: string;
  /** A page that explains the failure (CalDAV CORS). */
  help?: string;
  /** Records being encrypted or decrypted again, while a run does that. */
  progress?: Progress;
  /** The server says that the account's key ended: ask the person (`UnprovenError`). */
  unproven?: boolean;
  /** Confirm the PostgreSQL restore before following its older history. */
  databaseRestored?: boolean;
  /** The reported vault ended without a replacement. */
  startedOver?: boolean;
  /** When the last run finished without error, in milliseconds. */
  syncedAt?: number;
};

/** A stored row: every record has an id; the rest is the kind's own shape. */
export type Row = { id: string } & Record<string, unknown>;

/** A local change to send: the record as it is now, or `null` when it is gone from the account. */
export type Outgoing = { entry: OutboxEntry; data: Row | null };

export type RunInput = {
  account: Account;
  /** The session token or password from the secret store. */
  secret: string | undefined;
  /** The held data key, for accounts with end-to-end encryption. */
  key?: DataKey;
  /** What this device remembers of the account's vault (rsauth ADR-029). */
  memory?: Memory;
  changes: Outgoing[];
  /** Last seen `seq` by outbox key (`account|kind|id`). */
  meta: ReadonlyMap<string, number>;
  /** Previously confirmed sealed attachment records, by outbox key (Taskies only). */
  attachmentRecords?: ReadonlyMap<string, Envelope>;
  /** The device's data now (read-only). */
  snapshot: Snapshot;
  stillRestorable?: (kind: keyof Snapshot, row: Row) => boolean;
  restoreFileAvailable?: (attachment: Attachment) => Promise<boolean>;
  now: number;
  /** Told while records are encrypted again. */
  progress?: (progress: Progress) => void;
};

export type RunOutput = {
  restoredAttachments?: string[];
  sharing?: SharingStatus;
  /** Continue a multi-step operation only after this state commits. */
  followUp?: boolean;
  /** The account's new `state`. */
  state: unknown;
  /** Records to store or delete on the device. */
  remote: Change;
  /** Sync meta to store. */
  meta: SyncMeta[];
  /** Outbox entry ids the backend confirmed (or that need no upload). */
  done: string[];
  /** Acknowledged writes, distinct from refused changes that also leave the queue. */
  accepted?: ReadonlySet<string>;
  /** Attachment records confirmed at a new sequence with the same file (Taskies only). */
  unchangedAttachments?: ReadonlySet<string>;
  /** Tasks whose edit won over a deletion this device had not seen (Taskies only). */
  revived?: string[];
  /** Changes the backend refused, shown with the account. */
  warnings: string[];
  /** Only the person can open the account here: sync paused until they unlock. */
  locked?: boolean;
  /** The account's key vault as the run last read it (Taskies only). */
  vault?: VaultHeader;
  /** The key the run used, when the device did not hold it before (Taskies only). */
  key?: DataKey;
  /** What to remember of the vault from now on (Taskies only). */
  memory?: Memory;
  /** The server refused the encryption form read at the start of this run. */
  formChanged?: boolean;
  /** Something could not be written back in the current form yet. */
  incomplete?: boolean;
  /** A new secret to store, when the run signed in again (EteSync). */
  secret?: string;
};

/** Recheck a queued change immediately before retiring its original. */
export type CurrentChange = (entry: OutboxEntry) => boolean;

export interface Adapter {
  run(input: RunInput, current?: CurrentChange): Promise<RunOutput>;
  /** Remove a verified original only if every source revision is still current. */
  retire?(input: RunInput): Promise<boolean>;
  /** Attachment files, for backends that store them (Taskies); CalDAV keeps them local. */
  files?: Files;
  /** The account's key vault, for backends that keep one (Taskies). */
  vault?: Vault;
  /** The account's keys for shared lists (Taskies), opened with its data key. */
  groups?(input: VaultInput, key: DataKey, access: Access, allowOffline?: boolean): Promise<Groups>;
  /** Forgets the open keys of an account that this device locks or removes. */
  forget?(account: string): void;
}

/** Whose key vault a request is for. */
export type VaultInput = { account: Account; secret: string | undefined };

/**
 * The account's key vault (`docs/e2ee.md`, "Key Vault"). Change and disable requests hold the
 * proof of key possession: never log them.
 */
export interface Vault {
  /** The header, `undefined` while the account has no vault. */
  get(input: VaultInput): Promise<VaultHeader | undefined>;
  /** The account's ended keys, with the proof that a holder ended each. */
  retired(input: VaultInput): Promise<RetiredKey[]>;
  /** The epoch a new vault starts at: above every vault the account had. */
  next(input: VaultInput): Promise<number>;
  endToEndByDefault(input: VaultInput): Promise<boolean>;
  create(input: VaultInput, vault: NewVault): Promise<VaultHeader>;
  change(input: VaultInput, change: VaultChange): Promise<VaultHeader>;
  /** Replaces the vault's key, and with it the sharing key. */
  rotate(input: VaultInput, rotation: VaultRotation): Promise<VaultHeader>;
  serverKey(input: VaultInput): Promise<string>;
  restoreServerKey(
    input: VaultInput,
    body: { epoch: number; proof: string; serverKey: string }
  ): Promise<void>;
  open(input: VaultInput, deviceKey: string): Promise<string>;
  startOver(input: VaultInput, kid: string): Promise<void>;
  startTransfer(input: VaultInput, offer: VaultTransferOffer): Promise<void>;
  transferOffer(input: VaultInput, requestId: string): Promise<VaultTransferOffer>;
  approveTransfer(input: VaultInput, approval: ApproveVaultTransferRequest): Promise<void>;
  collectTransfer(input: VaultInput, requestId: string): Promise<string | null>;
  /** Records that a slot unlocked, for its last use. */
  used(input: VaultInput, slot: string): Promise<void>;
}

/**
 * Where an attachment's file goes or comes from. With `key`, an upload is encrypted, and a
 * download that is encrypted is decrypted.
 */
export type FileInput = {
  account: Account;
  secret: string | undefined;
  key?: DataKey;
  attachmentRecord?: Envelope;
};

export interface Files {
  /**
   * Uploads the bytes of an attachment whose record the backend already has. Resolves `false`
   * when the backend does not know the record (yet), to try again on a later run.
   */
  upload(input: FileInput & { attachment: Attachment; file: Blob }): Promise<boolean>;
  /** Downloads an attachment's file. */
  download(input: FileInput & { attachment: Attachment }): Promise<Blob>;
}

/** A failed run. `retryAfter` (milliseconds) holds scheduled runs back, as after a 429. */
export class SyncError extends Error {
  constructor(
    message: string,
    readonly status: Exclude<Status, "synced" | "syncing">,
    readonly retryAfter?: number,
    readonly help?: string
  ) {
    super(message);
    this.name = "SyncError";
  }
}

/** The account's key ended by what the server says, and nobody ended it here. */
export class UnprovenError extends SyncError {
  constructor(
    message: string,
    readonly startedOver = false,
    readonly databaseRestored = false
  ) {
    super(message, "error");
    this.name = "UnprovenError";
  }
}

export class EncryptionSetupRequired extends SyncError {
  constructor() {
    super("Save a recovery key in Settings, Accounts to start syncing.", "locked");
  }
}

/** `fetch`, injectable for tests. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Adds a put or a delete of one record to a change. */
export function remoteRow(change: Change, kind: keyof Snapshot, id: string, data: unknown): void {
  const rows = (change[kind] ?? {}) as { put?: Row[]; delete?: string[] };
  (change[kind] as typeof rows) = rows;
  rows.put = rows.put?.filter((row) => row.id !== id);
  rows.delete = rows.delete?.filter((other) => other !== id);
  if (data && typeof data === "object") {
    rows.put = [...(rows.put ?? []), data as Row];
  } else {
    rows.delete = [...(rows.delete ?? []), id];
  }
}

/** Splits a list into chunks of at most `size`. */
export function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}
