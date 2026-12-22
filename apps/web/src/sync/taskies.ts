// The Taskies API adapter (`docs/sync.md`, "Taskies API"): pushes outbox changes with their
// base `seq`, pulls everything after the cursor, and pages while the server says `more`.
//
// With end-to-end encryption (`docs/e2ee.md`) it also reads the account's key vault at the start
// of every run, and rsauth's `standing` says what it means: off (records are plaintext), locked
// (this device needs the key, so nothing is sent) or unlocked. While unlocked it encrypts what it
// pushes and decrypts what it pulls. A record or file in another form (plaintext, or under a key
// that was replaced) is written back in the current one, whichever device finds it; after the key
// changed, a run reads the account from the start to find them all. Turning off works the same way
// towards plaintext, and removes the vault last. The cryptography is `@taskies/wasm/crypto`, loaded
// only for accounts that use it.

import {
  apiRoutes,
  CHECKSUM_HEADER,
  errorResponseSchema,
  type ListRole,
  listRoleSchema,
  MAX_PUSH,
  type PushChange,
  type SyncRecord,
  type SyncResponse,
  syncResponseSchema,
} from "@taskies/contracts";
import type { Attachment } from "@taskies/wasm";
import {
  disableVault,
  fileProbeBytes,
  isEnvelope,
  isSealedFile,
  isVaultError,
  loadCrypto,
  olderKeys,
  openFile,
  openRecord,
  opensFile,
  type Standing,
  sealFile,
  sealRecord,
  standing,
  type VaultHeader,
} from "@taskies/wasm/crypto";
import type { Change, Kind, SyncMeta } from "@web/store/types";
import { KINDS, syncKey } from "@web/store/types";
import { baseUrl } from "@web/sync/auth";
import { digest } from "@web/sync/digest";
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
  UnprovenError,
} from "@web/sync/types";
import { TaskiesVault } from "@web/sync/vault";
import { z } from "zod";

/**
 * What a Taskies account keeps in `state`: the cursor; `vault`, the key id of the account's key
 * vault (encryption is on while it is set; gone means it was off, with proof); `vaultEpoch`, the
 * lowest epoch a vault of the account may have now, as a key of this device proved, which never
 * goes back; `form`, the key id under which this device found every record and file of the
 * account, so while it differs from `vault` a run reads all of them; `leaving` while this device
 * turns encryption off. `shares` are the shared lists the account can reach, with its role in each.
 */
export type TaskiesState = {
  cursor: number;
  vault?: string;
  vaultEpoch?: number;
  form?: string;
  leaving?: boolean;
  shares?: Record<string, ListRole>;
};

const CONTENT = new Set<string>(KINDS);

export function readState(state: unknown): TaskiesState {
  const value = (state ?? {}) as Partial<TaskiesState>;
  const cursor = typeof value.cursor === "number" && value.cursor >= 0 ? value.cursor : 0;
  const result: TaskiesState = { cursor };
  if (typeof value.vault === "string" && value.vault) result.vault = value.vault;
  if (typeof value.vaultEpoch === "number") result.vaultEpoch = value.vaultEpoch;
  if (typeof value.form === "string" && value.form) result.form = value.form;
  if (value.leaving) result.leaving = true;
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
  "The encryption keys on the server are older than, or do not match, this device's key, so sync is stopped for this account.";

const UNPROVEN =
  "The server says that encryption was turned off or got a new key, but this device cannot check that. Sync is stopped until you confirm it in Settings, Accounts.";

const UNREADABLE = "The file could not be decrypted: it is damaged or was changed.";

const LOCKED = "Locked: enter your encryption passphrase.";

/** The server's codes for a record in the wrong form (`docs/e2ee.md`, "Server Rules"). */
const FORM_CODES = new Set(["ENCRYPTION_REQUIRED", "ENCRYPTION_KEY_REPLACED", "ENCRYPTION_OFF"]);

/** How often a run writes back records that changed form again meanwhile. */
const ROUNDS = 5;

/** Drops a record from a change, if it has one. */
function forget(change: Change, kind: Kind, id: string): void {
  const rows = change[kind] as { put?: { id: string }[]; delete?: string[] } | undefined;
  if (!rows) return;
  rows.put = rows.put?.filter((row) => row.id !== id);
  rows.delete = rows.delete?.filter((other) => other !== id);
  if (!rows.put?.length && !rows.delete?.length) delete change[kind];
}

/** Attachment files on the Taskies API (`PUT` and `GET /api/v1/attachments/{id}`). */
class TaskiesFiles implements Files {
  constructor(
    private readonly fetcher: Fetch,
    private readonly vault: TaskiesVault
  ) {}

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

  /** Stores a file as it is. Resolves `false` while the server lacks the record. */
  async put({ account, secret }: FileInput, id: string, file: Blob, checksum?: string) {
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const headers: Record<string, string> = {
      authorization: `Bearer ${secret}`,
      "content-type": "application/octet-stream",
    };
    if (checksum) headers[CHECKSUM_HEADER] = checksum;
    const response = await this.send(this.url(account, id), { method: "PUT", headers, body: file });
    if (response.status === 404) return false;
    if (!response.ok) throw await failure(response);
    return true;
  }

  private async open({ account, secret }: FileInput, id: string): Promise<Response | undefined> {
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const response = await this.send(this.url(account, id), {
      headers: { authorization: `Bearer ${secret}` },
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw await failure(response);
    return response;
  }

  /** The file as the server has it; `undefined` when it has none. */
  async get(input: FileInput, id: string): Promise<Blob | undefined> {
    return (await this.open(input, id))?.blob();
  }

  /** The start of a file on the server and its size, enough to tell its key (`opensFile`). */
  async probe(input: FileInput, id: string): Promise<Probe | undefined> {
    const response = await this.open(input, id);
    if (!response) return undefined;
    const size = Number(response.headers.get("content-length") ?? Number.NaN);
    if (!response.body || !Number.isSafeInteger(size)) return probe(await response.blob());
    const head = new Uint8Array(Math.min(size, fileProbeBytes()));
    const reader = response.body.getReader();
    let filled = 0;
    while (filled < head.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, head.length - filled);
      head.set(part, filled);
      filled += part.length;
    }
    await reader.cancel().catch(() => undefined);
    return { head: head.subarray(0, filled), size };
  }

  async upload(input: FileInput & { attachment: Attachment; file: Blob }): Promise<boolean> {
    const { attachment, file, key } = input;
    if (!key) return this.put(input, attachment.id, file, attachment.sha256);
    // Encrypted before it leaves the device. Its chunks carry their own checks.
    await loadCrypto();
    return this.put(input, attachment.id, await sealFile(key, attachment.id, file));
  }

  async download(input: FileInput & { attachment: Attachment }): Promise<Blob> {
    const { attachment, key } = input;
    const file = await this.get(input, attachment.id);
    if (!file) throw new SyncError("The server does not have this file yet.", "error");
    // Encryption always adds bytes, so a file of the record's size is not encrypted.
    if (!key && file.size === attachment.size) return file;
    if (file.size === attachment.size) {
      // Not encrypted (yet), so only the checksum in its record vouches for it.
      if ((await digest(file)) === attachment.sha256.toLowerCase()) return file;
      throw new SyncError("The file does not match its attachment: it was changed.", "error");
    }
    if (!key) throw new SyncError(UNREADABLE, "error");
    await loadCrypto();
    const { head, size } = await probe(file);
    const opens = (keys: DataKey) => opensFile(keys, attachment.id, head, size);
    const owner = opens(key) ? key : olderKeys(key, await this.vault.retired(input)).find(opens);
    try {
      if (owner) return await openFile(owner, attachment.id, file);
    } catch {
      // A later chunk was changed or cut off.
    }
    throw new SyncError(UNREADABLE, "error");
  }
}

/** The start of a file and its size. */
type Probe = { head: Uint8Array; size: number };

async function probe(file: Blob): Promise<Probe> {
  const head = new Uint8Array(await file.slice(0, fileProbeBytes()).arrayBuffer());
  return { head, size: file.size };
}

/** A record to write back in the current form: its data, and the version it was read at. */
type Repair = { kind: Kind; id: string; data: unknown; updatedAt: number; base: number };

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
  /** The vault changed since this run read it: refused changes go out again. */
  formChanged = false;
  /** What the vault meant when it was read last. */
  standing: Standing = "off";
  /** The vault as this run last read it: `null` for none, `undefined` before reading. */
  header: VaultHeader | null | undefined;
  /** The keys that the held key replaced: records under them still open. */
  older: DataKey[] = [];
  /** A pulled record needs a key this run does not know: read the vault again first. */
  stopped = false;
  /** Records of unknown keys are leftovers to skip, as the vault was read again already. */
  skipUnknown = false;
  /** Records in another form than the current one, by outbox key. */
  readonly repairs = new Map<string, Repair>();
  /** Outbox keys of records this run wrote back. */
  private readonly repaired = new Set<string>();
  /** Attachments whose file may be in another form, by id. */
  readonly files = new Map<string, Attachment>();
  /** A record or file could not be written back: the next run looks again. */
  incomplete = false;
  /** The run reads the whole account, so every file is looked at. */
  reading = false;

  constructor(
    readonly account: string,
    readonly state: TaskiesState,
    readonly key: DataKey | undefined
  ) {}

  /** Encryption is on and this device lacks its key: it must wait for the passphrase. */
  get locked(): boolean {
    return this.standing === "locked";
  }

  /** The key everything is written under, `undefined` for plaintext. */
  get target(): DataKey | undefined {
    return this.standing === "unlocked" && !this.state.leaving ? this.key : undefined;
  }

  /** Every key this device can open records with. */
  get keys(): DataKey[] {
    return this.key ? [this.key, ...this.older] : [];
  }

  /**
   * A record's data in plaintext, and whether the server has it in the current form.
   * `undefined` leaves it out: with a warning, or because the run must stop (`stopped`).
   */
  private async open(
    kind: string,
    id: string,
    data: unknown
  ): Promise<{ data: unknown; current: boolean } | undefined> {
    if (data === null || !CONTENT.has(kind)) return { data, current: true };
    if (typeof data !== "object" || !("sealed" in data)) return { data, current: !this.target };
    await loadCrypto();
    if (!isEnvelope(data)) return undefined;
    const key = this.keys.find((held) => held.kid === data.kid);
    if (!key) {
      // The key may have changed since this run read the vault.
      if (!this.skipUnknown) this.stopped = true;
      else this.warn(`An encrypted ${kind} record was skipped: this device has no key for it.`);
      return undefined;
    }
    try {
      return { data: openRecord(key, kind, id, data), current: key === this.target };
    } catch {
      this.warn(
        `An encrypted ${kind} record could not be decrypted (damaged or changed on the server) and was skipped.`
      );
      return undefined;
    }
  }

  warn(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }

  /** Tasks whose push won over a deletion made elsewhere. */
  private readonly revived: string[] = [];

  /** Adds one sync response. */
  async absorb(response: SyncResponse): Promise<void> {
    if (response.shares) {
      const roles = response.shares.map(
        ({ id, role }) => [id, listRoleSchema.parse(role)] as const
      );
      this.state.shares = Object.fromEntries(roles);
    }
    for (const accepted of response.accepted) this.accept(accepted);
    for (const rejected of response.rejected) await this.reject(rejected);
    for (const record of response.pull) {
      if (this.stopped) return;
      await this.store(record);
      // Stop right before a record this run cannot read; it comes again.
      if (!this.stopped) this.state.cursor = record.seq;
    }
    if (!this.stopped) this.state.cursor = response.cursor;
  }

  private accept(accepted: SyncResponse["accepted"][number]): void {
    const key = syncKey(this.account, accepted.kind as Kind, accepted.id);
    // A copy pulled earlier in this run is older than the change the server just took, unless
    // that copy is what this run wrote back.
    if (!this.repaired.has(key)) forget(this.remote, accepted.kind as Kind, accepted.id);
    this.repairs.delete(key);
    this.seqs.set(key, accepted.seq);
    this.done.push(key);
    if (accepted.revived && accepted.kind === "tasks") this.revived.push(accepted.id);
  }

  private async reject(rejected: SyncResponse["rejected"][number]): Promise<void> {
    const key = syncKey(this.account, rejected.kind as Kind, rejected.id);
    if (rejected.reason !== "conflict" || !rejected.current) {
      if (this.repaired.has(key)) this.incomplete = true;
      // Refused because the vault changed since this run read it: the change goes out again, in
      // the new form, next time.
      if (rejected.code && FORM_CODES.has(rejected.code)) this.formChanged = true;
      this.invalid.set(
        key,
        `A change to ${rejected.kind} was refused: ${rejected.message ?? rejected.reason}.`
      );
      return;
    }
    // The server's copy is newer, or the role in a shared list does not allow the change (then
    // with a message): store it instead of the local change.
    if (rejected.message) this.warn(rejected.message);
    const { data, seq, updatedAt } = rejected.current;
    const opened = await this.adopt(rejected.kind as Kind, rejected.id, data, seq, updatedAt);
    if (this.stopped) return;
    if (opened) remoteRow(this.remote, rejected.kind as Kind, rejected.id, opened.data);
    this.seqs.set(key, seq);
    this.done.push(key);
  }

  /** Opens a record of the server, and notes when it or its file is in another form. */
  private async adopt(kind: Kind, id: string, data: unknown, seq: number, updatedAt: number) {
    const opened = await this.open(kind, id, data);
    if (!opened) return undefined;
    const key = syncKey(this.account, kind, id);
    if (opened.current) this.repairs.delete(key);
    else this.repairs.set(key, { kind, id, data: opened.data, updatedAt, base: seq });
    if (kind === "attachments") {
      if (opened.data === null) this.files.delete(id);
      else if (this.reading || !opened.current) this.files.set(id, opened.data as Attachment);
    }
    return opened;
  }

  /** A pulled record, decrypted, into the run's remote changes. */
  private async store(record: SyncRecord): Promise<void> {
    const kind = record.kind as Kind;
    const opened = await this.adopt(kind, record.id, record.data, record.seq, record.updatedAt);
    if (!opened) return;
    const key = syncKey(this.account, kind, record.id);
    this.seqs.set(key, record.seq);
    // An accepted change comes back in a later page while `more` is true: no-op.
    if (this.pushed.has(key) && same(this.pushed.get(key), opened.data)) return;
    remoteRow(this.remote, kind, record.id, opened.data);
  }

  /** What to send for a record's data: an envelope while encryption is on. */
  async outgoing(kind: string, id: string, data: unknown): Promise<PushChange["data"]> {
    if (this.locked) throw new SyncError(LOCKED, "locked");
    const key = this.target;
    if (data === null || !key) return data as PushChange["data"];
    await loadCrypto();
    return sealRecord(key, kind, id, data) as PushChange["data"];
  }

  /** The changes that write the noted records back in the current form. */
  async rewrites(): Promise<PushChange[]> {
    const push: PushChange[] = [];
    for (const [key, { kind, id, data, updatedAt, base }] of this.repairs) {
      this.pushed.set(key, data);
      this.repaired.add(key);
      push.push({ kind, id, data: await this.outgoing(kind, id, data), updatedAt, base });
    }
    this.repairs.clear();
    return push;
  }

  output(): RunOutput {
    const done = [...this.done];
    if (!this.formChanged) {
      done.push(...this.invalid.keys());
      for (const message of this.invalid.values()) this.warn(message);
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
    this.vault = new TaskiesVault(fetcher);
    this.files = new TaskiesFiles(fetcher, this.vault);
  }

  async run(input: RunInput): Promise<RunOutput> {
    const { account, secret, key } = input;
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const run = new Run(account.id, readState(account.state), key);
    await this.readVault(input, run);
    // Never push plaintext, never store what cannot be read: wait for the passphrase.
    if (run.locked) return run.output();
    const { state } = run;
    if (state.leaving || (state.vault && state.form !== state.vault)) {
      run.reading = true;
      state.cursor = 0;
    }
    await this.exchange(input, run, await this.changes(input, run));
    if (!run.locked) await this.repair(input, run);
    if (run.locked || run.incomplete || run.formChanged) return run.output();
    if (state.leaving) await this.leave(input, run);
    else if (state.vault) state.form = state.vault;
    return run.output();
  }

  /**
   * Reads the account's vault and applies what it means (`docs/e2ee.md`, "What a Device Does").
   * Throws when the server cannot be trusted with anything: it went back in time, changed the
   * vault, or cannot prove that the held key ended.
   */
  private async readVault({ account, secret }: RunInput, run: Run, again = false): Promise<void> {
    const { state, key } = run;
    const input = { account, secret };
    const header = await this.vault.get(input);
    run.header = header ?? null;
    if (!header && !state.vault) {
      // Never on, or off with proof when it was read before.
      run.standing = "off";
      return;
    }
    await loadCrypto();
    const settled = header?.kid === key?.kid && state.form === header?.kid && !again;
    const retired = key && !settled ? await this.vault.retired(input) : [];
    try {
      run.standing = standing(key, state.vaultEpoch ?? 0, header, retired);
      run.older = key && retired.length ? olderKeys(key, retired) : [];
    } catch (error) {
      if (isVaultError(error, "Unproven")) throw new UnprovenError(UNPROVEN);
      throw new SyncError(FORGED, "error");
    }
    if (header) state.vault = header.kid;
    else delete state.vault;
    if (header && run.standing === "unlocked") {
      state.vaultEpoch = header.epoch;
    } else {
      delete state.leaving;
      // The held key proved when it ended, so a vault from before that is an old one.
      const end = retired.find((ended) => ended.kid === key?.kid);
      if (end) state.vaultEpoch = Math.max(state.vaultEpoch ?? 0, end.epoch + 1);
    }
    if (state.form !== state.vault) delete state.form;
  }

  /**
   * Pushes in batches and pulls while the server says `more`, until done or locked. A record of
   * a key this run does not know makes it read the vault again: encryption may have been turned
   * on, or its key replaced, meanwhile. What stays unknown after that is skipped.
   */
  private async exchange(input: RunInput, run: Run, push: PushChange[]): Promise<void> {
    const batches = chunks(push, MAX_PUSH);
    let next = 0;
    let more = false;
    do {
      const batch = batches[next++] ?? [];
      const response = await this.post(input, run, batch);
      await run.absorb(response);
      more = response.more;
      if (run.stopped) {
        await this.readVault(input, run, true);
        if (run.locked) return;
        run.stopped = false;
        run.skipUnknown = true;
        more = true;
      }
    } while (more || next < batches.length);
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

  /** Writes back the records, then the files, that the run found in another form. */
  private async repair(input: RunInput, run: Run): Promise<void> {
    const total = run.repairs.size + run.files.size;
    let done = 0;
    const step = (count: number) => {
      done = Math.min(total, done + count);
      input.progress?.({ done, total });
    };
    for (let round = 0; run.repairs.size && !run.formChanged; round++) {
      if (round === ROUNDS) {
        run.incomplete = true;
        return;
      }
      for (const batch of chunks(await run.rewrites(), MAX_PUSH)) {
        await this.exchange(input, run, batch);
        if (run.locked) return;
        step(batch.length);
      }
    }
    if (run.formChanged) return;
    for (const attachment of run.files.values()) {
      try {
        await this.repairFile(input, run, attachment);
      } catch (error) {
        if (error instanceof SyncError && error.status !== "error") throw error;
        run.incomplete = true;
        run.warn(`The file ${attachment.name} could not be written back yet.`);
      }
      step(1);
    }
    run.files.clear();
  }

  /** Uploads an attachment's file again when it is not in the current form. */
  private async repairFile(input: RunInput, run: Run, attachment: Attachment): Promise<void> {
    const { account, secret } = input;
    const { id } = attachment;
    const target = run.target;
    const files: FileInput = { account, secret, key: target };
    const probed = await this.files.probe(files, id);
    if (!probed) return;
    await loadCrypto();
    const { head, size } = probed;
    // Encryption always adds bytes, so a file of the record's size is not encrypted.
    const plain = size === attachment.size;
    const owner = plain ? undefined : run.keys.find((key) => opensFile(key, id, head, size));
    if (plain ? !target : owner !== undefined && owner === target) return;
    if (!plain && !owner) {
      run.warn(
        isSealedFile(head, size)
          ? `The file ${attachment.name} is encrypted with a key this device does not have.`
          : `The file ${attachment.name} does not match its attachment.`
      );
      return;
    }
    const stored = await this.files.get(files, id);
    if (!stored) return;
    const file = owner ? await openFile(owner, id, stored) : stored;
    await this.files.upload({ ...files, attachment, file });
  }

  /**
   * Everything on the server is plaintext again: removes the vault, then reads once more what
   * other devices encrypted meanwhile (`docs/e2ee.md`, "Turning Off").
   */
  private async leave(input: RunInput, run: Run): Promise<void> {
    const { state, key, header } = run;
    if (!key || !header) return;
    const { account, secret } = input;
    await this.vault.disable(
      { account, secret },
      disableVault(header, key, state.vaultEpoch ?? null)
    );
    run.header = null;
    run.standing = "off";
    run.reading = false;
    delete state.vault;
    delete state.form;
    delete state.leaving;
    await this.exchange(input, run, []);
    if (!run.locked) await this.repair(input, run);
  }

  private async post(
    { account, secret }: RunInput,
    run: Run,
    push: PushChange[]
  ): Promise<SyncResponse> {
    const { cursor, leaving } = run.state;
    // Only this route takes plaintext while the account still has its vault.
    const route = leaving ? apiRoutes.syncPlaintext : apiRoutes.sync;
    let response: Response;
    try {
      response = await this.fetcher(`${baseUrl(account.url)}${route}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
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
