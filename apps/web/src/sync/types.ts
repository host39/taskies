// The contract between the sync engine and its adapters (`docs/sync.md`, "Client Engine").
// An adapter talks to one kind of backend; the engine owns the outbox, the store and the
// schedule, so adapters stay free of IndexedDB and React.

import type { Account, Attachment } from "@taskies/wasm";
import type { NewVault, VaultChange, VaultDisable, VaultHeader } from "@taskies/wasm/crypto";
import type { Change, OutboxEntry, Snapshot, SyncMeta } from "@web/store/types";

/** What the UI shows for an account. */
export type Status = "synced" | "syncing" | "offline" | "error" | "signedOut" | "locked";

/**
 * An account's data key for end-to-end encryption (`docs/e2ee.md`), cached in the secret store
 * after unlock: the key id and the key, both base64url.
 */
export type DataKey = { kid: string; key: string };

export type AccountStatus = {
  status: Status;
  /** Why the last run failed, or what it skipped (rejected changes). */
  message?: string;
  /** A page that explains the failure (CalDAV CORS). */
  help?: string;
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
  /** The cached data key, for accounts with end-to-end encryption. */
  key?: DataKey;
  changes: Outgoing[];
  /** Last seen `seq` by outbox key (`account|kind|id`). */
  meta: ReadonlyMap<string, number>;
  /** The device's data now (read-only). */
  snapshot: Snapshot;
  now: number;
};

export type RunOutput = {
  /** The account's new `state`. */
  state: unknown;
  /** Records to store or delete on the device. */
  remote: Change;
  /** Sync meta to store. */
  meta: SyncMeta[];
  /** Outbox entry ids the backend confirmed (or that need no upload). */
  done: string[];
  /** Tasks whose edit won over a deletion this device had not seen (Taskies only). */
  revived?: string[];
  /** Changes the backend refused, shown with the account. */
  warnings: string[];
  /** The account's key vault needs a key this device does not have: sync paused. */
  locked?: boolean;
  /** The account's key vault as the run last read it, `null` for none (Taskies only). */
  vault?: VaultHeader | null;
  /** The server refused the encryption form read at the start of this run. */
  formChanged?: boolean;
  /** A new secret to store, when the run signed in again (EteSync). */
  secret?: string;
};

export interface Adapter {
  run(input: RunInput): Promise<RunOutput>;
  /** Attachment files, for backends that store them (Taskies); CalDAV keeps them local. */
  files?: Files;
  /** The account's key vault, for backends that keep one (Taskies). */
  vault?: Vault;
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
  /**
   * The epoch a new vault starts at: above every vault the account had, so epochs never go
   * back (1 on a server from before start epochs).
   */
  next(input: VaultInput): Promise<number>;
  create(input: VaultInput, vault: NewVault): Promise<VaultHeader>;
  change(input: VaultInput, change: VaultChange): Promise<VaultHeader>;
  disable(input: VaultInput, request: VaultDisable): Promise<void>;
  /** Records that a slot unlocked, for its last use. */
  used(input: VaultInput, slot: string): Promise<void>;
}

/**
 * Where an attachment's file goes or comes from. `key` is set when the account encrypts its
 * files: they are encrypted before the upload and decrypted after the download.
 */
export type FileInput = { account: Account; secret: string | undefined; key?: DataKey };

export interface Files {
  /**
   * Uploads the bytes of an attachment whose record the backend already has. Resolves `false`
   * when the backend does not know the record (yet), to try again on a later run.
   */
  upload(input: FileInput & { attachment: Attachment; bytes: ArrayBuffer }): Promise<boolean>;
  /** Downloads an attachment's bytes. */
  download(input: FileInput & { id: string }): Promise<ArrayBuffer>;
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
