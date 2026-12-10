// The Taskies API adapter (`docs/sync.md`, "Taskies API"): pushes outbox changes with their
// base `seq`, pulls everything after the cursor, and pages while the server says `more`.
//
// With end-to-end encryption (`docs/e2ee.md`) it also reads the account's key vault at the start
// of every run and keeps the keyring in `state`, encrypts what it pushes, decrypts what it pulls,
// pauses (locked) when encryption needs a key this device lacks, moves an enabled keyring into a
// new vault, and rewrites every record and file after encryption is turned on or off. While the
// account has a vault, the vault decides; the keyring only decides for accounts without one. The
// cryptography is `@taskies/wasm/crypto`, loaded only for accounts that use it.

import {
  apiRoutes,
  CHECKSUM_HEADER,
  errorResponseSchema,
  MAX_PUSH,
  type PushChange,
  REQUEST_ID_HEADER,
  type SyncRecord,
  type SyncResponse,
  syncResponseSchema,
} from "@taskies/contracts";
import type { Attachment } from "@taskies/wasm";
import {
  checkKeyring,
  checkVault,
  type Envelope,
  isEnvelope,
  type Keyring,
  loadCrypto,
  moveKeyring,
  openFile,
  openRecord,
  sealedSize,
  sealFile,
  sealRecord,
  type VaultHeader,
  verifyKeyring,
} from "@taskies/wasm/crypto";
import { log } from "@web/logging";
import type { Change, Kind, SyncMeta } from "@web/store/types";
import { KINDS, syncKey } from "@web/store/types";
import { baseUrl } from "@web/sync/auth";
import {
  type Adapter,
  chunks,
  type DataKey,
  type Fetch,
  type FileInput,
  type Files,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";
import { refused, TaskiesVault } from "@web/sync/vault";

/** The record kind and id of the keyring (`docs/e2ee.md`). */
export const KEYRING = "keyring";

/**
 * What a Taskies account keeps in `state`: the cursor and, once the account has one, the last
 * keyring seen or made here (`keyringSeq` is its `seq`, the `base` of the next keyring push).
 * `pending` means the keyring still has to be pushed; `rewrite` that every record and file must
 * be rewritten in the current form (encrypted or plaintext). `vault` is the key id of the last
 * key vault seen and `vaultEpoch` the highest epoch checked or seen for it; `drop` means the
 * keyring record must be deleted on the server, since the vault's secrets no longer match it.
 * While the account has a vault, pulled keyrings decide nothing: their `seq` goes to
 * `keyringBase` (the `base` of the next keyring push) and `keyringSeq` stays where it was, so a
 * server cannot widen the window of plaintext records a device accepts. `off` is the sealed
 * "off" keyring of a vault removal in progress. `released` is the key id of a cached key that a
 * sealed "off" keyring showed was turned off, so a vault of another key may follow it.
 */
export type TaskiesState = {
  cursor: number;
  keyring?: Keyring;
  keyringSeq?: number;
  pending?: boolean;
  rewrite?: boolean;
  vault?: string;
  vaultEpoch?: number;
  drop?: boolean;
  keyringBase?: number;
  off?: Keyring;
  released?: string;
};

const CONTENT = new Set<string>(KINDS);

export function readState(state: unknown): TaskiesState {
  const value = (state ?? {}) as Partial<TaskiesState>;
  const cursor = typeof value.cursor === "number" && value.cursor >= 0 ? value.cursor : 0;
  const result: TaskiesState = { cursor };
  if (value.keyring && typeof value.keyring === "object") result.keyring = value.keyring;
  if (typeof value.keyringSeq === "number") result.keyringSeq = value.keyringSeq;
  if (value.pending) result.pending = true;
  if (value.rewrite) result.rewrite = true;
  if (typeof value.vault === "string" && value.vault) result.vault = value.vault;
  if (typeof value.vaultEpoch === "number") result.vaultEpoch = value.vaultEpoch;
  if (value.drop) result.drop = true;
  if (typeof value.keyringBase === "number") result.keyringBase = value.keyringBase;
  if (value.off && typeof value.off === "object") result.off = value.off;
  if (typeof value.released === "string" && value.released) result.released = value.released;
  return result;
}

/**
 * The key id encryption is on with: the vault's while the account has one, whatever the keyring
 * says; otherwise an enabled keyring's; `undefined` while it is off.
 */
export function currentKid(state: TaskiesState): string | undefined {
  if (state.vault) return state.vault;
  return state.keyring?.enabled === true ? state.keyring.kid : undefined;
}

/** The `base` of the next keyring push: the `seq` of the last keyring seen. */
export function keyringBase(state: TaskiesState): number | null {
  return state.keyringBase ?? state.keyringSeq ?? null;
}

/** The key id a cached key must have to be used: the vault's, else the keyring's. */
function keyKid(state: TaskiesState): string | undefined {
  return state.vault ?? state.keyring?.kid;
}

/** True when the account's vault or keyring turns encryption on. */
export function encrypted(state: unknown): boolean {
  return currentKid(readState(state)) !== undefined;
}

/** The cached key when it opens the account's vault, or its keyring without a vault. */
export function usableKey(state: unknown, key: DataKey | undefined): DataKey | undefined {
  const kid = keyKid(readState(state));
  return key && kid !== undefined && key.kid === kid ? key : undefined;
}

/** Deep equality of JSON values, ignoring key order (the server stores `jsonb`). */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a).filter(([, value]) => value !== undefined);
  const right = new Map(Object.entries(b).filter(([, value]) => value !== undefined));
  return (
    left.length === right.size &&
    left.every(([key, value]) => right.has(key) && same(value, right.get(key)))
  );
}

/** Seconds from a `Retry-After` header or the error body, as milliseconds. */
function retryAfter(response: Response, details: unknown): number {
  const header = Number(response.headers.get("retry-after"));
  const body = (details as { retryAfterSecs?: unknown } | undefined)?.retryAfterSecs;
  const seconds = typeof body === "number" ? body : header > 0 ? header : 60;
  return seconds * 1000;
}

/** A failed answer as a `SyncError`: signed out on 401, held back on 429. */
async function failure(response: Response): Promise<SyncError> {
  const json: unknown = await response.json().catch(() => undefined);
  const body = errorResponseSchema.safeParse(json).data;
  const text = body?.error ?? `The server answered ${response.status}.`;
  if (response.status === 401) {
    return new SyncError("Your session ended. Sign in again.", "signedOut");
  }
  if (response.status === 429) {
    return new SyncError(text, "error", retryAfter(response, body?.details));
  }
  return new SyncError(text, "error");
}

const FORGED =
  "The encryption keyring on the server does not match this device's key, so sync is stopped for this account. If encryption was turned off and on again on another device, remove this account here and add it again.";

const LOCKED = "Locked: enter your encryption passphrase.";

/** The server's reasons for refusing a record in the wrong form (`docs/e2ee.md`, "Server Rules"). */
const ENCRYPTION_REASONS = new Set([
  "End-to-end encryption is on for this account: update the app and unlock encryption to sync this change.",
  "End-to-end encryption is off for this account.",
  "This record is encrypted with another key than the account's keyring: unlock encryption again to sync this change.",
]);

/** Drops a record from a change, if it has one. */
function forget(change: Change, kind: Kind, id: string): void {
  const rows = change[kind] as { put?: { id: string }[]; delete?: string[] } | undefined;
  if (!rows) return;
  rows.put = rows.put?.filter((row) => row.id !== id);
  rows.delete = rows.delete?.filter((other) => other !== id);
  if (!rows.put?.length && !rows.delete?.length) delete change[kind];
}

/** True when bytes start like an encrypted file (`TKE1`, `docs/e2ee.md`). */
function isSealedFile(bytes: Uint8Array): boolean {
  return bytes.length >= 44 && new TextDecoder().decode(bytes.subarray(0, 4)) === "TKE1";
}

/** Hex SHA-256, for the checksum header of encrypted uploads. */
async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Attachment files on the Taskies API (`PUT` and `GET /api/v1/attachments/{id}`). */
class TaskiesFiles implements Files {
  constructor(private readonly fetcher: Fetch) {}

  private url(account: FileInput["account"], id: string): string {
    return `${baseUrl(account.url)}${apiRoutes.attachments}/${encodeURIComponent(id)}`;
  }

  private async send(input: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetcher(input, init);
    } catch {
      throw new SyncError("The server cannot be reached.", "offline");
    }
  }

  /** Stores bytes as they are. Resolves `false` while the server lacks the record. */
  async put(
    { account, secret }: FileInput,
    id: string,
    bytes: ArrayBuffer | Uint8Array,
    checksum: string
  ): Promise<boolean> {
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const response = await this.send(this.url(account, id), {
      method: "PUT",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/octet-stream",
        [CHECKSUM_HEADER]: checksum,
        [REQUEST_ID_HEADER]: crypto.randomUUID(),
      },
      body: bytes as BodyInit,
    });
    if (response.status === 404) return false;
    if (!response.ok) throw await failure(response);
    return true;
  }

  /** The bytes as the server has them; `undefined` when it has none. */
  async get({ account, secret }: FileInput, id: string): Promise<Uint8Array | undefined> {
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const response = await this.send(this.url(account, id), {
      headers: { authorization: `Bearer ${secret}`, [REQUEST_ID_HEADER]: crypto.randomUUID() },
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw await failure(response);
    return new Uint8Array(await response.arrayBuffer());
  }

  async upload(
    input: FileInput & { attachment: Attachment; bytes: ArrayBuffer }
  ): Promise<boolean> {
    const { attachment, bytes, key } = input;
    if (!key) return this.put(input, attachment.id, bytes, attachment.sha256);
    // Encrypted before it leaves the device; the server checks the size of what it gets.
    await loadCrypto();
    const sealed = sealFile(key.key, key.kid, attachment.id, new Uint8Array(bytes));
    return this.put(input, attachment.id, sealed, await sha256(sealed));
  }

  async download(input: FileInput & { id: string }): Promise<ArrayBuffer> {
    const bytes = await this.get(input, input.id);
    if (!bytes) throw new SyncError("The server does not have this file yet.", "error");
    if (!input.key) return bytes.slice().buffer;
    await loadCrypto();
    try {
      return openFile(input.key.key, input.key.kid, input.id, bytes).slice().buffer;
    } catch {
      throw new SyncError(
        "The file could not be decrypted: it is damaged or was changed.",
        "error"
      );
    }
  }
}

/** One run's work and results. */
class Run {
  readonly remote: Change = {};
  /** New `seq` by outbox key. */
  readonly seqs = new Map<string, number>();
  readonly done: string[] = [];
  readonly warnings: string[] = [];
  /** Changes the server refused as invalid, by outbox key, with the message. */
  readonly invalid = new Map<string, string>();
  /** What this run sent, in plaintext, by outbox key. */
  readonly pushed = new Map<string, unknown>();
  /** The keyring changed (pulled from the server): refused changes go out again. */
  keyringChanged = false;
  /** A pulled keyring or record needs a key this device does not have: stop. */
  locked = false;
  /** Envelopes without a key are leftovers to skip, not a reason to stop. */
  skipUnknown = false;
  /** The cursor the current request was sent with: records at or below it are not new. */
  floor = 0;
  /** Outbox keys of the records this run rewrites into the keyring's form. */
  readonly rewriting = new Set<string>();
  /** A rewrite was refused: the next run rewrites again. */
  rewriteRefused = false;
  /** The vault as this run last read it: `null` for none, `undefined` before reading. */
  header: VaultHeader | null | undefined;

  constructor(
    readonly account: string,
    readonly state: TaskiesState,
    public key: DataKey | undefined
  ) {}

  get enabled(): boolean {
    return currentKid(this.state) !== undefined;
  }

  /** The key when it opens the vault, or the keyring without a vault. */
  get usable(): DataKey | undefined {
    return this.key && keyKid(this.state) === this.key.kid ? this.key : undefined;
  }

  /**
   * The vault read at the start of the run (`docs/e2ee.md`, "Vault Client Rules"). With the key
   * of its key id, its seal must verify and its epoch must not be below the one stored for it;
   * otherwise sync stops. Its key id and epoch go into `state`.
   */
  async adoptVault(header: VaultHeader | undefined): Promise<void> {
    this.header = header ?? null;
    if (!header) return;
    const same = this.state.vault === header.kid;
    const seen = same ? (this.state.vaultEpoch ?? 0) : 0;
    if (this.key?.kid === header.kid) {
      await loadCrypto();
      try {
        checkVault(header, this.key, seen);
      } catch {
        throw new SyncError(FORGED, "error");
      }
    } else if (same && header.epoch < seen) {
      // Without the key the seal cannot be checked, but an older epoch is still a rollback.
      throw new SyncError(FORGED, "error");
    }
    this.state.vault = header.kid;
    this.state.vaultEpoch = Math.max(seen, header.epoch);
  }

  /** True when a keyring says "off" for the held key's id, with a seal of that key. */
  sealedOff(data: unknown): boolean {
    const keyring = data as Keyring | null | undefined;
    const key = this.key;
    if (!keyring || !key || keyring.enabled !== false || keyring.kid !== key.kid) return false;
    try {
      checkKeyring(keyring);
      return verifyKeyring(keyring, key.key);
    } catch {
      return false;
    }
  }

  /** Encryption is on and this device lacks its key: it must wait for the passphrase. */
  get waiting(): boolean {
    return this.enabled && !this.usable;
  }

  /**
   * A keyring from the server. A keyring with this device's key id must carry a seal that
   * verifies; while this device holds the key of an enabled keyring, encryption can only be
   * turned off by a keyring sealed with that key. Otherwise sync stops: the server, or someone
   * on it, tried to replace or turn off the keyring. A keyring of the same key that is older
   * than the one this device knows (a rollback, or the server's copy of a change not pushed
   * yet) is ignored, and seeing the same keyring again does not move `keyringSeq`.
   */
  async adoptKeyring(data: unknown, seq: number): Promise<void> {
    if (this.state.vault) {
      // The vault decides: the keyring is kept, unchecked, for the move and for old devices, whose
      // copy is stale by design.
      if (data && typeof data === "object") this.state.keyring = data as Keyring;
      else delete this.state.keyring;
      this.state.keyringBase = seq;
      return;
    }
    await loadCrypto();
    const keyring = data as Keyring | null;
    const held = this.enabled ? this.usable : undefined;
    if (!keyring) {
      if (held) throw new SyncError(FORGED, "error");
      delete this.state.keyring;
      return;
    }
    try {
      // The exact shape, so `enabled` is a boolean and nothing reads a field the seal skips.
      checkKeyring(keyring);
    } catch {
      throw new SyncError(FORGED, "error");
    }
    const verified = this.key !== undefined && keyring.kid === this.key.kid;
    if (verified && !verifyKeyring(keyring, (this.key as DataKey).key)) {
      throw new SyncError(FORGED, "error");
    }
    if (held && keyring.enabled !== true && keyring.kid !== held.kid) {
      throw new SyncError(FORGED, "error");
    }
    const known = this.state.keyring;
    if (known && same(keyring, known) && this.state.keyringSeq !== undefined) return;
    if (verified && known?.kid === keyring.kid && keyring.updatedAt < known.updatedAt) {
      this.warnings.push("An older copy of the encryption settings was ignored.");
      return;
    }
    if (!same(keyring, known)) this.keyringChanged = true;
    this.state.keyring = keyring;
    this.state.keyringSeq = seq;
  }

  /**
   * A pulled record's data, decrypted. `undefined` means skip it (with a warning); `locked`
   * is set when the record needs a key this device does not have.
   */
  async open(kind: string, id: string, data: unknown, seq: number): Promise<unknown> {
    if (data === null || !CONTENT.has(kind)) return data;
    if (typeof data === "object" && "e2ee" in data) {
      return this.decrypt(kind, id, data as Envelope);
    }
    if (this.enabled && (seq > (this.state.keyringSeq ?? 0) || seq <= this.floor)) {
      // An honest server refuses plaintext while encryption is on, and only sends what is newer
      // than the cursor: the only plaintext it may still hold is older than the keyring and
      // not rewritten yet.
      this.warnings.push(`An unencrypted ${kind} record was ignored: encryption is on.`);
      return undefined;
    }
    return data;
  }

  private async decrypt(kind: string, id: string, envelope: Envelope): Promise<unknown> {
    await loadCrypto();
    const key = this.key?.kid === envelope.kid ? this.key : undefined;
    if (!key) {
      // Without the key of the vault or keyring, wait for the passphrase. Without a vault: with
      // no keyring yet, or one that does not match the record, a newer keyring may come later in
      // the pull, so stop and look for it (`seeking`); records still unknown after that, or of a
      // key other than the vault's, are leftovers.
      const seeking =
        !this.state.vault && (this.enabled || !this.state.keyring) && !this.skipUnknown;
      if (this.waiting || seeking) {
        this.locked = true;
      } else {
        this.warnings.push(
          `An encrypted ${kind} record was skipped: this device has no key for it.`
        );
      }
      return undefined;
    }
    try {
      return openRecord(key.key, key.kid, kind, id, envelope);
    } catch {
      this.warnings.push(
        `An encrypted ${kind} record could not be decrypted (damaged or changed on the server) and was skipped.`
      );
      return undefined;
    }
  }

  /** Whether the last response said more records wait. */
  more = false;

  /** Adds one sync response. Returns `false` when the run must stop (locked). */
  async absorb(response: SyncResponse): Promise<boolean> {
    this.floor = this.state.cursor;
    this.more = response.more;
    for (const accepted of response.accepted) this.accept(accepted);
    for (const rejected of response.rejected) await this.reject(rejected);
    // The keyring first: it decides how the records of the same page are read.
    const keyring = response.pull.find((record) => record.kind === KEYRING);
    if (keyring) await this.adoptKeyring(keyring.data, keyring.seq);
    let cursor = this.state.cursor;
    let stopped = false;
    for (const record of response.pull) {
      if (record.kind !== KEYRING) await this.store(record);
      if (this.locked) {
        // Stop right before the record this device cannot read; it comes again after unlock.
        stopped = true;
        break;
      }
      cursor = record.seq;
    }
    if (this.waiting) this.locked = true;
    this.state.cursor = stopped ? cursor : response.cursor;
    return !this.locked;
  }

  private accept(accepted: SyncResponse["accepted"][number]): void {
    if (accepted.kind === KEYRING) {
      if (this.state.vault) {
        this.state.keyringBase = accepted.seq;
      } else {
        this.state.keyringSeq = accepted.seq;
        delete this.state.keyringBase;
      }
      delete this.state.pending;
      if (this.state.drop) {
        delete this.state.keyring;
        delete this.state.drop;
      }
      return;
    }
    // A copy pulled earlier in this run is older than the change the server just took.
    forget(this.remote, accepted.kind as Kind, accepted.id);
    const key = syncKey(this.account, accepted.kind as Kind, accepted.id);
    this.seqs.set(key, accepted.seq);
    this.done.push(key);
  }

  private async reject(rejected: SyncResponse["rejected"][number]): Promise<void> {
    if (rejected.kind === KEYRING && this.state.drop) {
      delete this.state.drop;
      this.warnings.push("The old encryption keyring could not be removed from the server.");
      return;
    }
    if (rejected.kind === KEYRING) {
      // Another device changed the keyring first: its keyring wins.
      delete this.state.pending;
      delete this.state.rewrite;
      if (rejected.current) await this.adoptKeyring(rejected.current.data, rejected.current.seq);
      this.warnings.push("The encryption settings were changed on another device.");
      return;
    }
    const key = syncKey(this.account, rejected.kind as Kind, rejected.id);
    if (this.rewriting.has(key)) this.rewriteRefused = true;
    if (rejected.reason !== "conflict" || !rejected.current) {
      // Refused because encryption was turned on or off since this run read the vault: the
      // change goes out again, in the new form, next time.
      if (rejected.message && ENCRYPTION_REASONS.has(rejected.message)) this.keyringChanged = true;
      this.invalid.set(
        key,
        `A change to ${rejected.kind} was refused: ${rejected.message ?? rejected.reason}.`
      );
      return;
    }
    // The server's copy is newer: store it instead of the local change.
    const { data, seq } = rejected.current;
    const opened = await this.open(rejected.kind, rejected.id, data, seq);
    if (opened !== undefined) remoteRow(this.remote, rejected.kind as Kind, rejected.id, opened);
    this.seqs.set(key, seq);
    this.done.push(key);
  }

  /** A pulled record, decrypted, into the run's remote changes. */
  private async store(record: SyncRecord): Promise<void> {
    const opened = await this.open(record.kind, record.id, record.data, record.seq);
    if (opened === undefined) return;
    const key = syncKey(this.account, record.kind as Kind, record.id);
    this.seqs.set(key, record.seq);
    // An accepted change comes back in a later page while `more` is true: no-op.
    if (this.pushed.has(key) && same(this.pushed.get(key), opened)) return;
    remoteRow(this.remote, record.kind as Kind, record.id, opened);
  }

  /** What to send for a record's data: an envelope while encryption is on. */
  async outgoing(kind: string, id: string, data: unknown): Promise<PushChange["data"]> {
    if (data === null || !this.enabled) return data as PushChange["data"];
    const key = this.usable;
    if (!key) throw new SyncError(LOCKED, "locked");
    await loadCrypto();
    const size =
      kind === "attachments"
        ? sealedSize(Number((data as { size?: number }).size ?? 0))
        : undefined;
    return sealRecord(key.key, key.kid, kind, id, data, size) as PushChange["data"];
  }

  output(): RunOutput {
    const done = [...this.done];
    if (this.keyringChanged) {
      // Refused in the old form: they go out again, in the new one, next time.
    } else {
      done.push(...this.invalid.keys());
      this.warnings.push(...this.invalid.values());
    }
    const meta: SyncMeta[] = [...this.seqs].map(([id, seq]) => ({ id, seq }));
    return {
      state: { ...this.state },
      remote: this.remote,
      meta,
      done,
      warnings: this.warnings,
      ...(this.locked ? { locked: true } : {}),
      ...(this.header !== undefined ? { vault: this.header } : {}),
    };
  }
}

export class TaskiesAdapter implements Adapter {
  readonly files: TaskiesFiles;
  readonly vault: TaskiesVault;

  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {
    this.files = new TaskiesFiles(fetcher);
    this.vault = new TaskiesVault(fetcher);
  }

  async run(input: RunInput): Promise<RunOutput> {
    const { account, secret, key } = input;
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const run = new Run(account.id, readState(account.state), key);
    const header = await this.vault.get({ account, secret });
    if (header) await this.release(account.url, secret, run, header.kid);
    await run.adoptVault(header);
    if (!header) await this.leaveVault(account.url, secret, run);
    if (run.waiting) {
      // Never push plaintext, never store what cannot be read: wait for the passphrase. Without
      // a vault, watch for a newer keyring (encryption turned off, or a key this device has).
      if (!run.state.vault) await this.watch(account.url, secret, run);
      if (run.waiting) {
        run.locked = true;
        return run.output();
      }
    }
    if (!run.enabled && input.changes.some((change) => change.data !== null)) {
      // Another device may have turned encryption on since the last pull: pull first, before
      // sending anything in plaintext, since even a refused push would show it to the server.
      await this.exchange(account.url, secret, run, []);
      if (run.locked && !run.waiting) await this.resume(account.url, secret, run);
      if (run.locked || run.waiting) {
        run.locked = true;
        return run.output();
      }
    }
    const push = await this.outgoing(input, run);
    const rewrites = run.state.rewrite
      ? await this.rewrites(account, secret, run)
      : { pushes: [], files: [] };
    push.push(...rewrites.pushes);
    await this.exchange(account.url, secret, run, push);
    if (run.locked && !run.waiting) await this.resume(account.url, secret, run);
    if (run.state.rewrite && !run.locked && !run.state.pending) {
      const files: FileInput = { account, secret, key: run.enabled ? run.usable : undefined };
      const complete = await this.rewriteFiles(files, run, rewrites.files);
      if (complete && !run.rewriteRefused) delete run.state.rewrite;
    }
    if (run.state.drop && !run.locked) await this.dropKeyring(account.url, secret, run, input.now);
    await this.move(input, run);
    return run.output();
  }

  /**
   * Deletes the keyring record once the vault's secrets no longer match its wraps, so an old
   * secret stops working on devices of the previous version (`docs/e2ee.md`, "Moving From the
   * Keyring"). The run has pulled everything, so `state` knows whether there is one.
   */
  private async dropKeyring(url: string, secret: string, run: Run, now: number): Promise<void> {
    const { keyring } = run.state;
    // A keyring that only says "off" holds no wraps, and devices that hold its key need it.
    if (!run.state.vault || !keyring?.enabled) {
      delete run.state.drop;
      return;
    }
    await this.exchange(url, secret, run, [
      {
        kind: KEYRING,
        id: KEYRING,
        data: null,
        updatedAt: Math.max(now, keyring.updatedAt + 1),
        base: keyringBase(run.state),
      },
    ]);
  }

  /**
   * No vault on the server, after one was seen (`docs/e2ee.md`, "Trust after a vault"). A device
   * that holds the vault's key takes that as "off" only when the keyring, known or pulled, says
   * off for that key id with a seal that verifies; otherwise the server may be hiding the vault,
   * and sync stops. After that, the keyring rules apply.
   */
  private async leaveVault(url: string, secret: string, run: Run): Promise<void> {
    const { vault, off } = run.state;
    if (!vault) return;
    await loadCrypto();
    if (off && run.sealedOff(off)) {
      // This device removed the vault and may have missed the answer: finish turning off.
      run.state.keyring = off;
      run.state.pending = true;
      run.state.rewrite = true;
    } else if (run.key && run.state.released !== run.key.kid) {
      await this.proveOff(url, secret, run);
    }
    delete run.state.off;
    delete run.state.vault;
    delete run.state.vaultEpoch;
    delete run.state.drop;
    // The keyring decides again, from the last one seen.
    if (run.state.keyringBase !== undefined) run.state.keyringSeq = run.state.keyringBase;
    delete run.state.keyringBase;
  }

  /**
   * A vault of key id `kid` while this device holds another key (`docs/e2ee.md`, "Trust after a
   * vault"): only a sealed "off" keyring of the held key lets it follow, so a server cannot swap
   * in a key of its own and then hide the vault to turn encryption off.
   */
  private async release(url: string, secret: string, run: Run, kid: string): Promise<void> {
    const key = run.key;
    if (!key || key.kid === kid || run.state.released === key.kid) return;
    await loadCrypto();
    if (run.state.off && run.sealedOff(run.state.off)) {
      delete run.state.off;
    } else {
      await this.proveOff(url, secret, run);
    }
    run.state.released = key.kid;
  }

  /** Finds the keyring saying "off" for the held key, sealed with it, or stops sync. */
  private async proveOff(url: string, secret: string, run: Run): Promise<void> {
    if (run.sealedOff(run.state.keyring)) return;
    // The keyring may be anywhere in the account's history: read it from the start.
    const found = await this.find(url, secret, 0);
    if (!found || !run.sealedOff(found.data)) throw new SyncError(FORGED, "error");
    run.state.keyring = found.data as unknown as Keyring;
    if (run.state.vault) run.state.keyringBase = found.seq;
    else run.state.keyringSeq = found.seq;
  }

  /**
   * Moves an enabled keyring into a new vault with the same key (`docs/e2ee.md`, "Moving From
   * the Keyring"), once the run is done and only with the key. A server that wants a fresh
   * sign-in first, or any other failure, leaves the account on the keyring until a later run.
   */
  private async move({ account, secret }: RunInput, run: Run): Promise<void> {
    const { keyring } = run.state;
    const key = run.usable;
    if (run.state.vault || run.locked || run.state.pending || !keyring?.enabled || !key) return;
    const remote = { account, secret };
    let header: VaultHeader | undefined;
    try {
      await loadCrypto();
      const start = await this.vault.next(remote);
      header = await this.vault.create(remote, moveKeyring(keyring, key, start));
    } catch (error) {
      if (!refused(error, "VAULT_EXISTS")) {
        const reauth = refused(error, "REAUTH_REQUIRED");
        log("warn", reauth ? "web.sync.vault.reauth-required" : "web.sync.vault.move-failed", {
          account: account.id,
          error: error instanceof Error ? error.name : undefined,
        });
        return;
      }
      // Another device moved it first.
      header = await this.vault.get(remote).catch(() => undefined);
    }
    if (header) await run.adoptVault(header);
  }

  /** Pulls from `cursor`, applying nothing, until the keyring turns up. */
  private async find(url: string, secret: string, cursor: number): Promise<SyncRecord | undefined> {
    let from = cursor;
    let more = true;
    while (more) {
      const response = await this.post(url, secret, from, []);
      const keyring = response.pull.find((record) => record.kind === KEYRING);
      if (keyring) return keyring;
      from = response.cursor;
      more = response.more;
    }
    return undefined;
  }

  /** Pushes in batches and pulls while the server says `more`, until done or locked. */
  private async exchange(url: string, secret: string, run: Run, push: PushChange[]): Promise<void> {
    const batches = chunks(push, MAX_PUSH);
    let next = 0;
    let more = false;
    do {
      const batch = batches[next++] ?? [];
      const response = await this.post(url, secret, run.state.cursor, batch);
      if (!(await run.absorb(response))) return;
      more = response.more;
    } while (more || next < batches.length);
  }

  /** The pending keyring, then the outbox changes, encrypted while encryption is on. */
  private async outgoing({ changes, meta, now }: RunInput, run: Run): Promise<PushChange[]> {
    const push: PushChange[] = [];
    const { keyring } = run.state;
    if (run.state.pending && keyring) {
      push.push({
        kind: KEYRING,
        id: KEYRING,
        data: keyring as unknown as PushChange["data"],
        updatedAt: keyring.updatedAt,
        base: keyringBase(run.state),
      });
    }
    for (const { entry, data } of changes) {
      run.pushed.set(entry.id, data);
      const updatedAt = data && typeof data.updatedAt === "number" ? data.updatedAt : now;
      push.push({
        kind: entry.kind,
        id: entry.record,
        data: await run.outgoing(entry.kind, entry.record, data),
        updatedAt,
        base: meta.get(entry.id) ?? null,
      });
    }
    return push;
  }

  /**
   * An encrypted record of an unknown key came before its keyring (a keyring rewrapped later has
   * a higher seq): finds the keyring, then goes on from where the pull stopped, skipping records
   * of keys still unknown.
   */
  private async resume(url: string, secret: string, run: Run): Promise<void> {
    await this.seek(url, secret, run);
    run.locked = false;
    while (await run.absorb(await this.post(url, secret, run.state.cursor, []))) {
      if (!run.more) break;
    }
  }

  /** Every record on the server, read from the start without applying anything. */
  private async everything(url: string, secret: string): Promise<SyncRecord[]> {
    const records: SyncRecord[] = [];
    let cursor = 0;
    let more = true;
    while (more) {
      const response = await this.post(url, secret, cursor, []);
      records.push(...response.pull);
      cursor = response.cursor;
      more = response.more;
    }
    return records;
  }

  /**
   * A server record in plaintext, and whether it is in the keyring's form already; `undefined`
   * (with a warning) for one this device cannot decrypt.
   */
  private plain(record: SyncRecord, run: Run): { plain: unknown; form: boolean } | undefined {
    if (!isEnvelope(record.data)) return { plain: record.data, form: !run.enabled };
    const envelope = record.data;
    try {
      if (run.key?.kid !== envelope.kid) throw new Error("no key");
      const plain = openRecord(run.key.key, run.key.kid, record.kind, record.id, envelope);
      return { plain, form: run.enabled && envelope.kid === run.usable?.kid };
    } catch {
      run.warnings.push(
        `An encrypted ${record.kind} record cannot be decrypted on this device and stays as it is.`
      );
      return undefined;
    }
  }

  /**
   * Reads every live record on the server from the start. Returns the changes that rewrite the
   * ones not in the keyring's form yet (local changes of this run take precedence), and every
   * attachment with its plaintext record, whose file may need rewriting too.
   */
  private async rewrites(
    account: RunInput["account"],
    secret: string,
    run: Run
  ): Promise<{ pushes: PushChange[]; files: Attachment[] }> {
    const pushes: PushChange[] = [];
    const files: Attachment[] = [];
    for (const record of await this.everything(account.url, secret)) {
      if (!CONTENT.has(record.kind) || record.data === null) continue;
      const read = this.plain(record, run);
      if (!read) continue;
      const key = syncKey(account.id, record.kind as Kind, record.id);
      if (record.kind === "attachments") {
        files.push((run.pushed.get(key) ?? read.plain) as Attachment);
      }
      if (read.form || run.pushed.has(key)) continue;
      run.pushed.set(key, read.plain);
      run.rewriting.add(key);
      pushes.push({
        kind: record.kind,
        id: record.id,
        data: await run.outgoing(record.kind, record.id, read.plain),
        updatedAt: record.updatedAt,
        base: record.seq,
      });
    }
    return { pushes, files };
  }

  /**
   * Rewrites the files of the attachments in the keyring's form. Returns `false` when a file
   * could not be rewritten, so the next run tries again.
   */
  private async rewriteFiles(
    input: FileInput,
    run: Run,
    attachments: Attachment[]
  ): Promise<boolean> {
    let complete = true;
    for (const attachment of attachments) {
      try {
        await this.rewriteFile(input, run, attachment);
      } catch (error) {
        if (error instanceof SyncError && error.status !== "error") throw error;
        complete = false;
        run.warnings.push(`The file ${attachment.name} was not rewritten yet.`);
      }
    }
    return complete;
  }

  /** Downloads a file and uploads it again encrypted or decrypted when it is not in form. */
  private async rewriteFile(input: FileInput, run: Run, attachment: Attachment): Promise<void> {
    const stored = await this.files.get(input, attachment.id);
    if (!stored) return;
    let bytes = stored;
    let sealed = false;
    if (run.key) {
      try {
        bytes = openFile(run.key.key, run.key.kid, attachment.id, stored);
        sealed = true;
      } catch {
        // Not encrypted with this device's key: plaintext, or another key's file.
      }
    }
    if (!sealed && isSealedFile(stored)) {
      run.warnings.push(`The file ${attachment.name} is encrypted with another key.`);
    } else if (input.key && !sealed) {
      await this.files.upload({ ...input, attachment, bytes: bytes.slice().buffer });
    } else if (!input.key && sealed) {
      await this.files.put(input, attachment.id, bytes, attachment.sha256);
    }
  }

  /** Pulls the records after the known keyring, applying nothing, for a newer keyring. */
  private async watch(url: string, secret: string, run: Run): Promise<void> {
    let cursor = Math.max(run.state.cursor, run.state.keyringSeq ?? 0);
    let more = true;
    while (more) {
      const response = await this.post(url, secret, cursor, []);
      const keyring = response.pull.find((record) => record.kind === KEYRING);
      if (keyring) {
        await run.adoptKeyring(keyring.data, keyring.seq);
        return;
      }
      cursor = response.cursor;
      more = response.more;
    }
  }

  /** Pulls from the run's cursor, applying nothing, until the keyring turns up. */
  private async seek(url: string, secret: string, run: Run): Promise<void> {
    let cursor = run.state.cursor;
    let more = true;
    while (more) {
      const response = await this.post(url, secret, cursor, []);
      const keyring = response.pull.find((record) => record.kind === KEYRING);
      if (keyring) {
        await run.adoptKeyring(keyring.data, keyring.seq);
        break;
      }
      cursor = response.cursor;
      more = response.more;
    }
    // Records of a key still unknown are leftovers this device cannot read; with a keyring
    // whose key it lacks, it waits for the passphrase instead (`waiting`).
    run.skipUnknown = true;
  }

  private async post(
    url: string,
    token: string,
    cursor: number,
    push: PushChange[]
  ): Promise<SyncResponse> {
    let response: Response;
    try {
      response = await this.fetcher(`${baseUrl(url)}${apiRoutes.sync}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REQUEST_ID_HEADER]: crypto.randomUUID(),
        },
        body: JSON.stringify(push.length ? { cursor, push } : { cursor }),
      });
    } catch {
      throw new SyncError("The server cannot be reached.", "offline");
    }
    if (!response.ok) throw await failure(response);
    const json: unknown = await response.json().catch(() => undefined);
    const parsed = syncResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new SyncError("The server sent an answer this app does not understand.", "error");
    }
    return parsed.data;
  }
}
