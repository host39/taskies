// The Taskies API adapter (`docs/sync.md`, "Taskies API"): pushes outbox changes with their
// base `seq`, pulls everything after the cursor, and pages while the server says `more`.
//
// With end-to-end encryption (`docs/e2ee.md`) it also reads the account's key vault at the start
// of every run, and rsauth's `standing` says what it means: off (records are plaintext), locked
// (this device needs the key, so nothing is sent) or unlocked. While unlocked it encrypts what it
// pushes and decrypts what it pulls. A record or file in another form (plaintext, or under a key
// that was replaced) is written back in the current one, whichever device finds it; after the key
// changed, a run reads the account from the start to find them all. Turning off works the same way
// towards plaintext, and removes the vault last.
//
// The records of a shared list are encrypted with the key of the list's group instead
// (`groups.ts`), with the owner's private fields in a part of their own under the account's key.
// The account's own lists that have a group are in `state.groups`; a record of one in any other
// form is written back like the rest. The cryptography is `@taskies/wasm/crypto`, loaded
// only for accounts that use it.

import {
  apiRoutes,
  CHECKSUM_HEADER,
  errorResponseSchema,
  MAX_PUSH,
  type PushChange,
  type SyncRecord,
  type SyncResponse,
  sharedListSchema,
  syncResponseSchema,
} from "@taskies/contracts";
import {
  type Attachment,
  checkSyncRecord,
  joinShared,
  listOf,
  type Project,
  splitShared,
} from "@taskies/wasm";
import {
  disableVault,
  fileProbeBytes,
  isEnvelope,
  isSealedFile,
  isShared,
  isVaultError,
  loadCrypto,
  olderKeys,
  openFile,
  openPart,
  openRecord,
  opensFile,
  type SharedEnvelope,
  type Standing,
  sealFile,
  sealPart,
  sealRecord,
  standing,
  type VaultHeader,
} from "@taskies/wasm/crypto";
import {
  type Change,
  INBOX,
  isRemoteInbox,
  KINDS,
  type Kind,
  type SyncMeta,
  syncKey,
} from "@web/store/types";
import { baseUrl } from "@web/sync/auth";
import { digest } from "@web/sync/digest";
import {
  GroupError,
  Groups,
  isGroupProblem,
  SharingRoutes,
  type SharingSeen,
} from "@web/sync/groups";
import { accountRequest } from "@web/sync/request";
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
  type VaultInput,
} from "@web/sync/types";
import { TaskiesVault } from "@web/sync/vault";
import { z } from "zod";

/**
 * What a Taskies account keeps in `state`: the cursor; `vault`, the key id of the account's key
 * vault (encryption is on while it is set; gone means it was off, with proof); `vaultEpoch`, the
 * lowest epoch a vault of the account may have now, as a key of this device proved, which never
 * goes back; `form`, the key id under which this device found every record and file of the
 * account, so while it differs from `vault` a run reads all of them; `leaving` while this device
 * turns encryption off. `shares` are the shared lists the account can reach. `groups` are the
 * account's own lists that are encrypted for a group, by list; only a project record that names
 * its group under the account's key puts one there, never the server. `joined` are the groups of
 * lists somebody else shares, by list; the server names one once, and cannot swap it while the
 * list is on this device. `unread` are groups whose records this device skipped, and `sharing` is
 * the last sharing key it saw.
 */
export type TaskiesState = {
  cursor: number;
  vault?: string;
  vaultEpoch?: number;
  form?: string;
  leaving?: boolean;
  shares?: Record<string, Share>;
  groups?: Record<string, string>;
  joined?: Record<string, string>;
  unread?: string[];
  sharing?: SharingSeen;
};

/** A shared list as the server describes it. */
export type Share = z.infer<typeof shareSchema>;

const shareSchema = sharedListSchema.omit({ id: true });
const groupsSchema = z.record(z.string(), z.string());
const sharingSchema = z.object({ kid: z.string(), revision: z.number() });

const CONTENT = new Set<string>(KINDS);

export function readState(state: unknown): TaskiesState {
  const value = (state ?? {}) as Partial<TaskiesState>;
  const cursor = typeof value.cursor === "number" && value.cursor >= 0 ? value.cursor : 0;
  const result: TaskiesState = { cursor };
  if (typeof value.vault === "string" && value.vault) result.vault = value.vault;
  if (typeof value.vaultEpoch === "number") result.vaultEpoch = value.vaultEpoch;
  if (typeof value.form === "string" && value.form) result.form = value.form;
  if (value.leaving) result.leaving = true;
  const shares = z.record(z.string(), shareSchema).safeParse(value.shares).data;
  if (shares) result.shares = shares;
  const groups = groupsSchema.safeParse(value.groups).data;
  if (groups) result.groups = groups;
  const joined = groupsSchema.safeParse(value.joined).data;
  if (joined) result.joined = joined;
  const unread = z.array(z.string()).safeParse(value.unread).data;
  if (unread?.length) result.unread = unread;
  const sharing = sharingSchema.safeParse(value.sharing).data;
  if (sharing) result.sharing = sharing;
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

const ENDED =
  "The server says that encryption was turned off. Sync is stopped until you confirm it in Settings, Accounts.";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
      return await accountRequest(this.fetcher, input, init);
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
      const opened = owner && (await openFile(owner, attachment.id, file));
      // Whoever has a replaced key can make such a file, but not its record.
      if (opened && (await digest(opened)) === attachment.sha256.toLowerCase()) return opened;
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

/** What a record's data says, and whether the server has it in the current form. */
type Opened = { data: unknown; current: boolean };

/** A record to write back in the current form: its data, and the version it was read at. */
type Repair = { kind: Kind; id: string; data: unknown; updatedAt: number; base: number };

/** One run's work and results. */
class Run {
  readonly remote: Change = {};
  /** New `seq` by outbox key. */
  readonly seqs = new Map<string, number>();
  readonly done: string[] = [];
  private readonly accepted = new Set<string>();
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
  /** Another list of the account turned out to have a group: its records are looked at again. */
  regrouped = false;
  /** A record was refused because its group is not the one of its list. */
  misplaced = false;
  /** The account's sharing keys, once the run needs them. */
  groups: Groups | undefined;
  /** Lists that are the account's own, whatever the server says about them. */
  private readonly mine: Set<string>;
  /** Lists on this device, whose group stays the one they came with. */
  private readonly present: Set<string>;
  private readonly listNames: Map<string, string>;
  /** What members see of a record this run sent to somebody else's list, by outbox key. */
  private readonly views = new Map<string, unknown>();

  constructor(
    readonly account: string,
    readonly state: TaskiesState,
    readonly key: DataKey | undefined,
    projects: Project[] = []
  ) {
    const own = projects.filter((project) => project.account === account);
    this.present = new Set(own.map(({ id }) => id));
    this.listNames = new Map(own.map(({ id, name }) => [id, name]));
    this.mine = new Set([...this.present].filter((id) => !this.joined(id)));
  }

  /** Encryption is on and this device lacks its key: it must wait for the passphrase. */
  get locked(): boolean {
    return this.standing === "locked";
  }

  /** The key everything is written under, `undefined` for plaintext. */
  get target(): DataKey | undefined {
    return this.standing === "unlocked" && !this.state.leaving ? this.key : undefined;
  }

  /**
   * This device found everything in the current form before. A record in another form is then not
   * a leftover: somebody without the current key made it, so it is refused.
   */
  get settled(): boolean {
    return this.target !== undefined && this.state.form === this.target.kid;
  }

  /** Every key this device can open records with. */
  get keys(): DataKey[] {
    return this.key ? [this.key, ...this.older] : [];
  }

  /**
   * A record's data in plaintext, and whether the server has it in the current form.
   * `undefined` leaves it out: with a warning, or because the run must stop (`stopped`).
   */
  private async open(kind: Kind, id: string, data: unknown): Promise<Opened | undefined> {
    if (data === null || !CONTENT.has(kind)) return { data, current: true };
    if (typeof data !== "object") {
      this.invalidRecord(kind);
      return undefined;
    }
    if (!("sealed" in data) && !("shared" in data)) {
      if (!this.target) return { data, current: true };
      if (this.settled || this.joined(listOf(kind, data))) return this.foreign(kind);
      return { data, current: false };
    }
    await loadCrypto();
    if (isShared(data)) return this.openShared(kind, id, data);
    if (!isEnvelope(data)) return undefined;
    const key = this.holder(kind, data.kid);
    if (!key) return undefined;
    try {
      const opened = openRecord(key, kind, id, data);
      checkSyncRecord(kind, opened, id);
      const list = listOf(kind, opened as object);
      if (list !== undefined) this.claim(list);
      return { data: opened, current: key === this.target && !this.groupOf(list) };
    } catch {
      return this.damaged(kind);
    }
  }

  /** Leaves out a record that anybody could have written. */
  private foreign(kind: string): undefined {
    this.warn(`A ${kind} record that is not encrypted with this account's key was refused.`);
  }

  /**
   * Notes a list as the account's own. The server cannot give it to somebody else, which would
   * encrypt it for their group.
   */
  private claim(list: string): void {
    this.mine.add(list);
    const { shares } = this.state;
    if (!this.target || !shares || !this.joined(list)) return;
    const { [list]: _, ...rest } = shares;
    this.state.shares = rest;
    this.warn("The server said that a list of yours belongs to somebody else, which was ignored.");
  }

  /** The key of the account with that id; without one the vault is read again, or it is skipped. */
  private holder(kind: string, kid: string): DataKey | undefined {
    const key = this.keys.find((held) => held.kid === kid);
    // The key may have changed since this run read the vault.
    if (!key && !this.skipUnknown) this.stopped = true;
    else if (!key) {
      this.warn(`An encrypted ${kind} record was skipped: this device has no key for it.`);
    }
    return key;
  }

  private invalidRecord(kind: Kind, list?: unknown): void {
    const name = typeof list === "string" ? (this.listNames.get(list) ?? list.slice(0, 100)) : "";
    this.warn(
      `A ${kind} record from ${name ? `“${name}”` : "the server"} was skipped because its data is invalid.`
    );
  }

  private damaged(kind: string): undefined {
    this.warn(
      `An encrypted ${kind} record could not be decrypted (damaged or changed on the server) and was skipped.`
    );
  }

  /** The group that encrypts a list of the account, or one somebody shares with it. */
  private groupOf(list: string | undefined): string | undefined {
    if (list === undefined) return undefined;
    return this.state.groups?.[list] ?? (this.joined(list) ? this.state.joined?.[list] : undefined);
  }

  private shareOf(list: string): Share | undefined {
    const { shares } = this.state;
    return shares && Object.hasOwn(shares, list) ? shares[list] : undefined;
  }

  /** Whether somebody else owns the list. */
  private joined(list: string | undefined): boolean {
    const share = list === undefined ? undefined : this.shareOf(list);
    return share !== undefined && share.role !== "owner";
  }

  /** A record of a shared list: the members' part, and the owner's in a list of the account. */
  private async openShared(
    kind: Kind,
    id: string,
    data: SharedEnvelope
  ): Promise<Opened | undefined> {
    if (data.list === INBOX) return this.damaged(kind);
    const own = data.own && this.holder(kind, data.own.kid);
    if (data.own && !own) return undefined;
    let key: DataKey;
    try {
      if (!this.groups) throw new GroupError("The keys of shared lists cannot be read now.");
      key = await this.groups.keys(data.group, data.shared.kid);
    } catch (error) {
      if (!isGroupProblem(error)) throw error;
      this.skip(data.group, error);
      return undefined;
    }
    try {
      const shared = openPart(key, "shared", kind, id, data.shared) as object;
      const fields = own && data.own ? openPart(own, "own", kind, id, data.own) : {};
      const { group, ...mine } = fields as Record<string, unknown>;
      let record: object;
      try {
        record = joinShared(kind, id, data.list, { shared, own: mine });
      } catch {
        this.invalidRecord(kind, data.list);
        return undefined;
      }
      if (kind === "projects" && group === data.group) this.regroup(id, data.group);
      // Whoever has a group's key can write for any list. An own list whose project comes later is
      // read again then.
      if (this.groupOf(data.list) !== data.group) {
        this.misplaced = true;
        return undefined;
      }
      return {
        data: kind === "projects" ? { ...record, inbox: false } : record,
        current: this.inForm(data, own),
      };
    } catch {
      return this.damaged(kind);
    }
  }

  /** Whether a shared list's record is in the form this device would write. */
  private inForm({ list, group }: SharedEnvelope, own: DataKey | undefined): boolean {
    // Its owner's devices take care of a list somebody else shares.
    if (this.joined(list)) return true;
    if (!this.target || this.state.groups?.[list] !== group) return false;
    return !own || own === this.target;
  }

  /** The account's own project names its group: from now on the list is written for it. */
  private regroup(list: string, group: string): void {
    this.claim(list);
    if (this.state.groups?.[list] === group) return;
    this.state.groups = { ...this.state.groups, [list]: group };
    this.regrouped = true;
  }

  /** Keeps the group of each list somebody else shares, as the server names it the first time. */
  private pin(): void {
    const joined = { ...this.state.joined };
    for (const list of Object.keys(joined)) if (!this.present.has(list)) delete joined[list];
    for (const [list, { group }] of Object.entries(this.state.shares ?? {})) {
      if (!group || !this.joined(list)) continue;
      joined[list] ??= group;
      this.present.add(list);
      if (joined[list] === group) continue;
      this.warn(
        "The server gave a list somebody shares with you another key, which was refused. If its owner started it again, leave the list and join it again."
      );
    }
    this.state.joined = joined;
  }

  /** Leaves out what a group encrypts until its key can be used. */
  private skip(group: string, error: unknown): void {
    this.state.unread = [...new Set([...(this.state.unread ?? []), group])];
    this.warn(`A shared list was skipped. ${error instanceof Error ? error.message : ""}`.trim());
  }

  warn(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }

  /** Tasks whose push won over a deletion made elsewhere. */
  private readonly revived: string[] = [];

  /** Adds one sync response. */
  async absorb(response: SyncResponse, batch: readonly PushChange[]): Promise<void> {
    if (response.shares) {
      this.state.shares = Object.fromEntries(
        response.shares
          .filter(({ id }) => id !== INBOX)
          .map(({ id, ...share }) => [id, shareSchema.parse(share)])
      );
      for (const list of this.mine) this.claim(list);
      this.pin();
    }
    const sent = new Set(batch.map(({ kind, id }) => syncKey(this.account, kind as Kind, id)));
    for (const accepted of response.accepted) {
      if (sent.has(syncKey(this.account, accepted.kind as Kind, accepted.id)))
        this.accept(accepted);
    }
    for (const rejected of response.rejected) {
      if (sent.has(syncKey(this.account, rejected.kind as Kind, rejected.id)))
        await this.reject(rejected);
    }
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
    const view = this.views.get(key);
    if (view) remoteRow(this.remote, accepted.kind as Kind, accepted.id, view);
    this.repairs.delete(key);
    this.seqs.set(key, accepted.seq);
    this.accepted.add(key);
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
    if (this.stopped || !opened) return;
    remoteRow(this.remote, rejected.kind as Kind, rejected.id, opened.data);
    this.seqs.set(key, seq);
    this.done.push(key);
  }

  /** Opens a record of the server, and notes when it or its file is in another form. */
  private async adopt(kind: Kind, id: string, data: unknown, seq: number, updatedAt: number) {
    if (!KINDS.includes(kind) || isRemoteInbox(kind, id)) return undefined;
    const opened = await this.open(kind, id, data);
    if (!opened) return undefined;
    let record = opened.data as Record<string, unknown> | null;
    try {
      if (record !== null) checkSyncRecord(kind, record, id);
      const list = record ? listOf(kind, record) : undefined;
      if (isRemoteInbox(kind, id, record) || list === INBOX) return undefined;
      if (record && list && this.joined(list)) {
        record = joinShared(kind, id, list, { shared: record, own: {} });
        opened.data = record;
      }
    } catch {
      this.invalidRecord(kind, kind === "projects" ? id : record?.projectId);
      return undefined;
    }
    const key = syncKey(this.account, kind, id);
    if (kind === "projects" && typeof record?.name === "string")
      this.listNames.set(id, record.name);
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

  /**
   * What to send for a record's data: an envelope while encryption is on. `undefined` when it
   * must not go out: the key of its list cannot be used now, or encryption is off here and the
   * list is somebody's encrypted one.
   */
  async outgoing(kind: Kind, id: string, data: unknown): Promise<PushChange["data"] | undefined> {
    if (this.locked) throw new SyncError(LOCKED, "locked");
    const key = this.target;
    if (data === null) return null;
    const list = listOf(kind, data as object);
    const group = this.groupOf(list);
    if (!key) return group && this.joined(list) ? undefined : (data as PushChange["data"]);
    await loadCrypto();
    if (!list || !group) return sealRecord(key, kind, id, data) as PushChange["data"];
    let held: DataKey;
    try {
      if (!this.groups) throw new GroupError("The keys of shared lists cannot be read now.");
      held = await this.groups.keys(group);
    } catch (error) {
      if (!isGroupProblem(error)) throw error;
      this.warn(`Changes to a shared list wait. ${error instanceof Error ? error.message : ""}`);
      return undefined;
    }
    const { shared, own } = splitShared(kind, data as object);
    const sealed: SharedEnvelope = {
      list,
      group,
      shared: sealPart(held, "shared", kind, id, shared),
    };
    if (this.joined(list)) {
      // Private fields stay with a list's owner, so this device does not keep its own either.
      if (Object.keys(own).length) this.views.set(syncKey(this.account, kind, id), shared);
    } else {
      const mine = kind === "projects" ? { ...own, group } : own;
      sealed.own = sealPart(key, "own", kind, id, mine);
    }
    return sealed as PushChange["data"];
  }

  /** The changes that write the noted records back in the current form. */
  async rewrites(): Promise<PushChange[]> {
    const push: PushChange[] = [];
    for (const [key, { kind, id, data, updatedAt, base }] of this.repairs) {
      const sent = await this.outgoing(kind, id, data);
      if (sent === undefined) {
        this.incomplete = true;
        continue;
      }
      this.pushed.set(key, data);
      this.repaired.add(key);
      const list = data && listOf(kind, data as object);
      const sourceList = typeof list === "string" && this.joined(list) ? list : undefined;
      push.push({ kind, id, data: sent, updatedAt, base, sourceList });
    }
    this.repairs.clear();
    return push;
  }

  output(): RunOutput {
    if (this.misplaced) this.warn("A record that does not belong to its shared list was refused.");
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
      accepted: this.accepted,
      revived: this.revived,
      warnings: this.warnings,
      ...(this.formChanged ? { formChanged: true } : {}),
      ...(this.locked ? { locked: true } : {}),
      ...(this.incomplete ? { incomplete: true } : {}),
      ...(this.header !== undefined ? { vault: this.header } : {}),
    };
  }
}

export class TaskiesAdapter implements Adapter {
  readonly files: TaskiesFiles;
  readonly vault: TaskiesVault;
  private readonly sharing: SharingRoutes;
  /** The sharing keys of each account, open while the app runs. */
  private readonly held = new Map<string, Groups>();

  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {
    this.vault = new TaskiesVault(fetcher);
    this.sharing = new SharingRoutes(fetcher);
    this.files = new TaskiesFiles(fetcher, this.vault);
  }

  async run(input: RunInput): Promise<RunOutput> {
    const { account, secret, key } = input;
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const run = new Run(account.id, readState(account.state), key, input.snapshot.projects);
    await this.readVault(input, run);
    // Never push plaintext, never store what cannot be read: wait for the passphrase.
    if (run.locked) return run.output();
    const { state } = run;
    await this.openGroups(input, run);
    if (state.leaving || (state.vault && state.form !== state.vault)) this.reread(run);
    await this.exchange(input, run, await this.changes(input, run));
    while (run.regrouped && !run.locked) {
      // Records this run saw before it knew the group may be in another form.
      this.reread(run);
      await this.exchange(input, run, []);
    }
    if (!run.locked) await this.repair(input, run);
    if (!run.locked) await this.settle(run);
    if (run.groups) state.sharing = run.groups.seen;
    if (run.locked || run.incomplete || run.formChanged) return run.output();
    if (state.leaving) await this.leave(input, run);
    else if (state.vault) state.form = state.vault;
    return run.output();
  }

  /** Forgets the open sharing keys of an account, which this device locks or removes. */
  forget(account: string): void {
    this.held.delete(account);
  }

  private reread(run: Run): void {
    run.reading = true;
    run.regrouped = false;
    run.misplaced = false;
    run.state.cursor = 0;
  }

  /** The sharing keys of an account this device can unlock with `key`. */
  async groups(input: VaultInput, key: DataKey): Promise<Groups> {
    const { id, state } = input.account;
    const held = this.held.get(id);
    if (held?.key.kid === key.kid) {
      held.refresh(input);
      return held;
    }
    await loadCrypto();
    const { sharing } = readState(state);
    const groups = await Groups.load(this.sharing, input, key, sharing);
    this.held.set(id, groups);
    return groups;
  }

  /**
   * Opens the account's sharing keys, and makes them the first time, so others can share lists
   * with it. Without them everything but shared lists still syncs.
   */
  private async openGroups({ account, secret }: RunInput, run: Run): Promise<void> {
    const { state, key } = run;
    if (run.standing !== "unlocked" || !key) return;
    try {
      run.groups = await this.groups({ account, secret }, key);
      const unread = state.unread ?? [];
      delete state.unread;
      for (const group of unread) {
        // Its records come again once the key can be used.
        const opened = await run.groups.open(group).catch((error: unknown) => {
          if (!isGroupProblem(error)) throw error;
        });
        if (opened) this.reread(run);
        else state.unread = [...(state.unread ?? []), group];
      }
    } catch (error) {
      if (!isGroupProblem(error)) throw error;
      if (state.groups || state.unread) run.warn(message(error));
    }
  }

  /** Takes the keys of the account's own lists from people who left them or were removed. */
  private async settle(run: Run): Promise<void> {
    const { groups, state } = run;
    if (!groups || !run.target) return;
    for (const [list, { role, people }] of Object.entries(state.shares ?? {})) {
      const group = state.groups?.[list];
      if (role !== "owner" || !group) continue;
      try {
        await groups.settle(group, people ?? []);
      } catch (error) {
        if (!isGroupProblem(error)) throw error;
        run.warn(`The key of a shared list could not be replaced yet. ${message(error)}`);
      }
    }
  }

  /**
   * Reads the account's vault and applies what it means (`docs/e2ee.md`, "What a Device Does").
   * Throws when the server cannot be trusted with anything: it went back in time, changed the
   * vault, or cannot prove that the held key ended.
   */
  private async readVault(
    { account, secret, turningOff = false }: RunInput,
    run: Run,
    again = false
  ): Promise<void> {
    const { state } = run;
    const input = { account, secret };
    const header = await this.vault.get(input);
    run.header = header ?? null;
    if (!header && !state.vault) {
      // Never on, or off when it was read before.
      run.standing = "off";
      if (!run.key) return;
      // The person confirmed the end: the key opens what is left under it, and then goes.
      await loadCrypto();
      run.older = olderKeys(run.key, await this.vault.retired(input));
      return;
    }
    await loadCrypto();
    // A key whose end the person confirmed says nothing about a vault that came after it.
    const key = state.vault || header?.kid === run.key?.kid ? run.key : undefined;
    const known = header?.kid === key?.kid && state.form === header?.kid && !again;
    const retired = key && !known ? await this.vault.retired(input) : [];
    try {
      run.standing = standing(key, state.vaultEpoch ?? 0, header, retired, turningOff);
    } catch (error) {
      if (isVaultError(error, "Unproven")) throw new UnprovenError(UNPROVEN);
      throw new SyncError(FORGED, "error");
    }
    // The server can keep an end that it refused, so the proof alone does not say that it is over.
    if (run.standing === "ended") throw new UnprovenError(ENDED);
    const replaced = retired.some((ended) => ended.kid === state.vault && ended.nextKid);
    // Only a holder of the key can replace it, so what it said about the lists still holds.
    if (header?.kid !== state.vault && !replaced) delete state.groups;
    // With encryption the sharing key goes too, and only the held key proves that it went off.
    const last = retired.find((ended) => ended.kid === key?.kid);
    if (!header || (last && !last.nextKid)) delete state.sharing;
    if (header) state.vault = header.kid;
    else delete state.vault;
    if (header && run.standing === "unlocked") {
      state.vaultEpoch = header.epoch;
    } else {
      delete state.leaving;
      // The held key proved when it ended, so a vault from before that is an old one.
      if (last) state.vaultEpoch = Math.max(state.vaultEpoch ?? 0, last.epoch + 1);
    }
    if (state.form !== state.vault) delete state.form;
    // Once everything is under the current key, a replaced one opens nothing any more.
    run.older = key && retired.length && !run.settled ? olderKeys(key, retired) : [];
    // This device refused what others wrote back in plaintext before the vault went.
    if (!header) state.cursor = 0;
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
      await run.absorb(response, batch);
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
      const sent = await run.outgoing(entry.kind, entry.record, data);
      if (sent === undefined) {
        // Without encryption the account leaves the list, and this device loses it with this run.
        if (!run.target) run.done.push(entry.id);
        continue;
      }
      run.pushed.set(entry.id, data);
      const updatedAt = data && typeof data.updatedAt === "number" ? data.updatedAt : entry.at;
      push.push({
        kind: entry.kind,
        id: entry.record,
        data: sent,
        updatedAt,
        base: meta.get(entry.id) ?? null,
        sourceList: entry.sourceList,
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
    // The vault stays while a group needs it. Nothing is encrypted for one any more.
    await run.groups?.end();
    this.held.delete(account.id);
    const vault = { account, secret };
    await this.vault.mayDisable(vault);
    await this.vault.disable(vault, disableVault(header, key, state.vaultEpoch ?? null));
    // A server that keeps the vault after this answer has an old one.
    state.vaultEpoch = header.epoch + 1;
    run.header = null;
    run.standing = "off";
    run.reading = false;
    delete state.vault;
    delete state.form;
    delete state.leaving;
    delete state.groups;
    delete state.joined;
    delete state.unread;
    delete state.sharing;
    run.groups = undefined;
    await this.exchange(input, run, []);
    if (!run.locked) await this.repair(input, run);
  }

  async retire(input: RunInput): Promise<boolean> {
    if (!input.secret || !input.changes.length || input.changes.length > MAX_PUSH) return false;
    const push: PushChange[] = input.changes.map(({ entry }) => ({
      kind: entry.kind,
      id: entry.record,
      updatedAt: input.now,
      base: input.meta.get(entry.id) ?? null,
      data: null,
    }));
    const response = await this.post(input, { state: readState(input.account.state) }, push, true);
    const accepted = new Set(
      response.accepted.map(({ kind, id }) => syncKey(input.account.id, kind as Kind, id))
    );
    return input.changes.every(({ entry }) => accepted.has(entry.id));
  }

  private async post(
    { account, secret }: RunInput,
    run: Pick<Run, "state">,
    push: PushChange[],
    retire = false
  ): Promise<SyncResponse> {
    const { cursor, leaving } = run.state;
    // Only this route takes plaintext while the account still has its vault.
    const route = retire
      ? apiRoutes.syncRetire
      : leaving
        ? apiRoutes.syncPlaintext
        : apiRoutes.sync;
    let response: Response;
    try {
      response = await accountRequest(this.fetcher, `${baseUrl(account.url)}${route}`, {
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
    if (retire && [404, 405, 413, 501].includes(response.status)) {
      // Older servers have no atomic retirement endpoint. Never fall back to ordinary sync.
      return { cursor, accepted: [], rejected: [], pull: [], more: false };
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
