// The Taskies API adapter (`docs/sync.md`, "Taskies API"): pushes outbox changes with their
// base `seq`, pulls everything after the cursor, and pages while the server says `more`.
//
// With end-to-end encryption (`docs/e2ee.md`) it also reads the account's key vault at the start
// of every run (encryption is on exactly while the account has one), encrypts what it pushes,
// decrypts what it pulls, pauses (locked) when encryption needs a key this device lacks, pushes
// the sealed "off" keyring after the vault was removed here, and rewrites every record and file
// after encryption is turned on or off. The cryptography is `@taskies/wasm/crypto`, loaded only
// for accounts that use it.

import {
  apiRoutes,
  CHECKSUM_HEADER,
  errorResponseSchema,
  type ListRole,
  listRoleSchema,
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
  openFile,
  openRecord,
  sealedSize,
  sealFile,
  sealRecord,
  type VaultHeader,
  verifyKeyring,
} from "@taskies/wasm/crypto";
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
import { TaskiesVault } from "@web/sync/vault";
import { z } from "zod";

/** The record kind and id of the keyring (`docs/e2ee.md`). */
export const KEYRING = "keyring";

/**
 * What a Taskies account keeps in `state`: the cursor; `vault`, the key id of the key vault seen
 * last (encryption is on while it is set); `vaultEpoch`, the highest vault epoch seen for the
 * account, which never goes back, also across vaults of new keys; `rewrite` when every record and
 * file must be rewritten in the current form (encrypted or plaintext). `keyring` is the last
 * keyring (a sealed "off" for a key id, `docs/e2ee.md`) pulled or made here and `keyringSeq` its
 * `seq`, the `base` of the next keyring push; `pending` means the keyring still has to be pushed.
 * `off` is the sealed "off" keyring of a vault removal in progress, and `released` the key id of a
 * cached key that a sealed "off" keyring showed was turned off, so a vault of another key may
 * follow it. `shares` are the shared lists the account can reach, with its role in each.
 */
export type TaskiesState = {
  cursor: number;
  vault?: string;
  vaultEpoch?: number;
  rewrite?: boolean;
  keyring?: Keyring;
  keyringSeq?: number;
  pending?: boolean;
  off?: Keyring;
  released?: string;
  shares?: Record<string, ListRole>;
};

const CONTENT = new Set<string>(KINDS);

export function readState(state: unknown): TaskiesState {
  const value = (state ?? {}) as Partial<TaskiesState>;
  const cursor = typeof value.cursor === "number" && value.cursor >= 0 ? value.cursor : 0;
  const result: TaskiesState = { cursor };
  if (typeof value.vault === "string" && value.vault) result.vault = value.vault;
  if (typeof value.vaultEpoch === "number") result.vaultEpoch = value.vaultEpoch;
  if (value.rewrite) result.rewrite = true;
  if (value.keyring && typeof value.keyring === "object") result.keyring = value.keyring;
  if (typeof value.keyringSeq === "number") result.keyringSeq = value.keyringSeq;
  if (value.pending) result.pending = true;
  if (value.off && typeof value.off === "object") result.off = value.off;
  if (typeof value.released === "string" && value.released) result.released = value.released;
  const shares = z.record(z.string(), listRoleSchema).safeParse(value.shares).data;
  if (shares) result.shares = shares;
  return result;
}

/** True when the account's vault turns encryption on. */
export function encrypted(state: unknown): boolean {
  return readState(state).vault !== undefined;
}

/** The cached key when it opens the account's vault. */
export function usableKey(state: unknown, key: DataKey | undefined): DataKey | undefined {
  const kid = readState(state).vault;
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
  "The encryption keys on the server do not match this device's key, so sync is stopped for this account. If encryption was turned off and on again on another device, remove this account here and add it again.";

const LOCKED = "Locked: enter your encryption passphrase.";

/** The server's reasons for refusing a record in the wrong form (`docs/e2ee.md`, "Server Rules"). */
const ENCRYPTION_REASONS = new Set([
  "End-to-end encryption is on for this account: unlock encryption to sync this change.",
  "End-to-end encryption is off for this account.",
  "This record is encrypted with another key than the account's key vault: unlock encryption again to sync this change.",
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
  /** Encryption was turned on or off since the vault was read: refused changes go out again. */
  formChanged = false;
  /** A pulled record needs a key this device does not have: stop. */
  locked = false;
  /** Envelopes without a key are leftovers to skip, not a reason to stop. */
  skipUnknown = false;
  /** Outbox keys of the records this run rewrites into the current form. */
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
    return this.state.vault !== undefined;
  }

  /** The key when it opens the vault. */
  get usable(): DataKey | undefined {
    return this.key && this.state.vault === this.key.kid ? this.key : undefined;
  }

  /**
   * The vault read at the start of the run (`docs/e2ee.md`, "Vault Client Rules"). Its epoch
   * must not be below the highest one stored for the account, whatever its key id (epochs rise
   * for the life of the account), and with the key of its key id its seal must verify;
   * otherwise sync stops. Its key id and epoch go into `state`.
   */
  async adoptVault(header: VaultHeader | undefined): Promise<void> {
    this.header = header ?? null;
    if (!header) return;
    const seen = this.state.vaultEpoch ?? 0;
    if (header.epoch < seen) throw new SyncError(FORGED, "error");
    if (this.key?.kid === header.kid) {
      await loadCrypto();
      try {
        checkVault(header, this.key, seen);
      } catch {
        throw new SyncError(FORGED, "error");
      }
    }
    this.state.vault = header.kid;
    this.state.vaultEpoch = header.epoch;
  }

  /** True when a keyring says "off" for the held key's id, with a seal of that key. */
  sealedOff(data: unknown): boolean {
    const keyring = data as Keyring | null | undefined;
    const key = this.key;
    if (!keyring || !key || keyring.kid !== key.kid) return false;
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
   * A keyring from the server: kept, unchecked, as the `base` of the next keyring push and to
   * prove "off" later without reading the account from the start. It decides nothing by itself;
   * `sealedOff` checks it when it is used.
   */
  adoptKeyring(data: unknown, seq: number): void {
    if (data && typeof data === "object") this.state.keyring = data as Keyring;
    this.state.keyringSeq = seq;
  }

  /**
   * A pulled record's data, decrypted. `undefined` means skip it (with a warning); `locked`
   * is set when the record needs a key this device does not have.
   */
  async open(kind: string, id: string, data: unknown): Promise<unknown> {
    if (data === null || !CONTENT.has(kind)) return data;
    if (typeof data === "object" && "e2ee" in data) {
      return this.decrypt(kind, id, data as Envelope);
    }
    if (this.enabled) {
      // An honest server refuses plaintext while the account has a vault: what it still holds is
      // older than the vault and gets rewritten.
      this.warnings.push(`An unencrypted ${kind} record was ignored: encryption is on.`);
      return undefined;
    }
    return data;
  }

  private async decrypt(kind: string, id: string, envelope: Envelope): Promise<unknown> {
    await loadCrypto();
    const key = this.key?.kid === envelope.kid ? this.key : undefined;
    if (!key) {
      // Without the vault's key, wait for the passphrase. Without a vault, encryption may have
      // been turned on since the run read it: stop, and read the vault again (`resume`); records
      // still unknown after that, or of a key other than the vault's, are leftovers.
      if (this.waiting || (!this.enabled && !this.skipUnknown)) {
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

  /** Tasks whose push won over a deletion made elsewhere. */
  private readonly revived: string[] = [];

  /** Whether the last response said more records wait. */
  more = false;

  /** Adds one sync response. Returns `false` when the run must stop (locked). */
  async absorb(response: SyncResponse): Promise<boolean> {
    this.more = response.more;
    if (response.shares) {
      const roles = response.shares.map(
        ({ id, role }) => [id, listRoleSchema.parse(role)] as const
      );
      this.state.shares = Object.fromEntries(roles);
    }
    for (const accepted of response.accepted) this.accept(accepted);
    for (const rejected of response.rejected) await this.reject(rejected);
    let cursor = this.state.cursor;
    let stopped = false;
    for (const record of response.pull) {
      if (record.kind === KEYRING) this.adoptKeyring(record.data, record.seq);
      else await this.store(record);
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
      this.state.keyringSeq = accepted.seq;
      delete this.state.pending;
      return;
    }
    // A copy pulled earlier in this run is older than the change the server just took.
    forget(this.remote, accepted.kind as Kind, accepted.id);
    const key = syncKey(this.account, accepted.kind as Kind, accepted.id);
    this.seqs.set(key, accepted.seq);
    this.done.push(key);
    if (accepted.revived && accepted.kind === "tasks") this.revived.push(accepted.id);
  }

  private async reject(rejected: SyncResponse["rejected"][number]): Promise<void> {
    if (rejected.kind === KEYRING) {
      // Another device pushed a keyring first. The newer "off" wins: an older one of this device
      // is dropped, a newer one goes out again on top of the other next time.
      const mine = this.state.keyring;
      const current = rejected.current;
      if (current) this.state.keyringSeq = current.seq;
      const theirs = current?.data as Keyring | null | undefined;
      if (
        !mine ||
        !theirs ||
        rejected.reason !== "conflict" ||
        theirs.updatedAt >= mine.updatedAt
      ) {
        delete this.state.pending;
        if (theirs) this.state.keyring = theirs;
        this.warnings.push("The encryption settings were changed on another device.");
      }
      return;
    }
    const key = syncKey(this.account, rejected.kind as Kind, rejected.id);
    if (this.rewriting.has(key)) this.rewriteRefused = true;
    if (rejected.reason !== "conflict" || !rejected.current) {
      // Refused because encryption was turned on or off since this run read the vault: the
      // change goes out again, in the new form, next time.
      if (rejected.message && ENCRYPTION_REASONS.has(rejected.message)) this.formChanged = true;
      this.invalid.set(
        key,
        `A change to ${rejected.kind} was refused: ${rejected.message ?? rejected.reason}.`
      );
      return;
    }
    // The server's copy is newer, or the role in a shared list does not allow the change (then
    // with a message): store it instead of the local change.
    if (rejected.message && !this.warnings.includes(rejected.message)) {
      this.warnings.push(rejected.message);
    }
    const { data } = rejected.current;
    const opened = await this.open(rejected.kind, rejected.id, data);
    if (opened !== undefined) remoteRow(this.remote, rejected.kind as Kind, rejected.id, opened);
    this.seqs.set(key, rejected.current.seq);
    this.done.push(key);
  }

  /** A pulled record, decrypted, into the run's remote changes. */
  private async store(record: SyncRecord): Promise<void> {
    const opened = await this.open(record.kind, record.id, record.data);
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
    if (this.formChanged) {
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
      revived: this.revived,
      warnings: this.warnings,
      ...(this.formChanged ? { formChanged: true } : {}),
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
    await this.readVault(account, secret, run);
    if (run.waiting) {
      // Never push plaintext, never store what cannot be read: wait for the passphrase.
      run.locked = true;
      return run.output();
    }
    const push = this.outgoing(run);
    for (const change of await this.changes(input, run)) push.push(change);
    const rewrites = run.state.rewrite
      ? await this.rewrites(account, secret, run)
      : { pushes: [], files: [] };
    push.push(...rewrites.pushes);
    await this.exchange(account.url, secret, run, push);
    if (run.locked && !run.waiting) await this.resume(account, secret, run);
    if (run.state.rewrite && !run.locked && !run.state.pending) {
      const files: FileInput = { account, secret, key: run.enabled ? run.usable : undefined };
      const complete = await this.rewriteFiles(files, run, rewrites.files);
      if (complete && !run.rewriteRefused) delete run.state.rewrite;
    }
    return run.output();
  }

  /** Reads the account's vault and applies it to the run, with the trust-after-vault rules. */
  private async readVault(account: RunInput["account"], secret: string, run: Run): Promise<void> {
    const header = await this.vault.get({ account, secret });
    if (header) await this.release(account.url, secret, run, header.kid);
    await run.adoptVault(header);
    if (!header) await this.leaveVault(account.url, secret, run);
  }

  /**
   * No vault on the server, after one was seen (`docs/e2ee.md`, "Trust after a vault"). A device
   * that holds the vault's key takes that as "off" only when the keyring, known or pulled, says
   * off for that key id with a seal that verifies; otherwise the server may be hiding the vault,
   * and sync stops.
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
    const found = await this.find(url, secret);
    if (!found || !run.sealedOff(found.data)) throw new SyncError(FORGED, "error");
    run.adoptKeyring(found.data, found.seq);
  }

  /** Pulls from the start, applying nothing, until the keyring turns up. */
  private async find(url: string, secret: string): Promise<SyncRecord | undefined> {
    let from = 0;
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

  /** The pending keyring, if any. */
  private outgoing(run: Run): PushChange[] {
    const { keyring } = run.state;
    if (!run.state.pending || !keyring) return [];
    return [
      {
        kind: KEYRING,
        id: KEYRING,
        data: keyring as unknown as PushChange["data"],
        updatedAt: keyring.updatedAt,
        base: run.state.keyringSeq ?? null,
      },
    ];
  }

  /** The outbox changes, encrypted while encryption is on. */
  private async changes({ changes, meta }: RunInput, run: Run): Promise<PushChange[]> {
    const push: PushChange[] = [];
    for (const { entry, data } of changes) {
      run.pushed.set(entry.id, data);
      const updatedAt = data && typeof data.updatedAt === "number" ? data.updatedAt : entry.at;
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
   * An encrypted record of an unknown key came while the run saw no vault: reads the vault
   * again (encryption may have been turned on meanwhile), then goes on from where the pull
   * stopped, skipping records of keys still unknown.
   */
  private async resume(account: RunInput["account"], secret: string, run: Run): Promise<void> {
    await this.readVault(account, secret, run);
    if (run.waiting) return;
    run.locked = false;
    run.skipUnknown = true;
    while (await run.absorb(await this.post(account.url, secret, run.state.cursor, []))) {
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
   * A server record in plaintext, and whether it is in the current form already; `undefined`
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
   * ones not in the current form yet (local changes of this run take precedence), and every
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
   * Rewrites the files of the attachments in the current form. Returns `false` when a file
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
