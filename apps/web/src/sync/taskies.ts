// The Taskies API adapter (`docs/sync.md`, "Taskies API"): pushes outbox changes with their
// base `seq`, pulls everything after the cursor, and pages while the server says `more`.
//
// Every account is encrypted (`docs/e2ee.md`). Each run reads the account's key vault first, and
// rsauth's `standing` says what it means: make the vault (a first sign-in), take the key from the
// server (while the account lets the server open it), locked (only the person can open it here, so
// nothing is sent) or ready. When ready it encrypts what it pushes and decrypts what it pulls; a
// readable record is never sent. A record under a key that was replaced is
// written back under the current one, whichever device finds it; after the key changed, a run
// reads the account from the start to find them all.
//
// Every list outside the Inbox has its own group key (`groups.ts`). Private fields and the
// project owner's proof are sealed under the account's key. The cryptography is `@taskies/wasm/crypto`.

import {
  apiRoutes,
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
  splitShared,
  syncPushBodyLimit,
  syncRecordDataLimit,
} from "@taskies/wasm";
import {
  type Access,
  createVault,
  deviceKey,
  type Envelope,
  importFileKey,
  isEnvelope,
  isShared,
  isVaultError,
  listGroup,
  loadCrypto,
  type Memory,
  newFileKey,
  olderKeys,
  openFile,
  openPart,
  openRecord,
  type RetiredKey,
  repairServerKey,
  type SharedEnvelope,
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
  GroupUnavailable,
  isGroupProblem,
  SharingRoutes,
  type SharingSeen,
  sharingSeenSchema,
} from "@web/sync/groups";
import { projectAccounts } from "@web/sync/outbox";
import { accountRequest, TRANSFER_REQUEST_TIMEOUT_MS } from "@web/sync/request";
import {
  joinedRestoreRecords,
  missingAfterRestore,
  type RestoreCandidate,
} from "@web/sync/taskies-restore";
import {
  type Adapter,
  chunks,
  type DataKey,
  EncryptionSetupRequired,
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
import { refused, TaskiesVault } from "@web/sync/vault";
import { z } from "zod";

/**
 * What a Taskies account keeps in `state`: the cursor; `vault`, the key id of the account's key
 * vault; `form`, the key id under which this device found every record and file of the account,
 * so while it differs from `vault` a run reads all of them. `shares` are the shared lists the
 * account can reach. `joined` are the groups of lists somebody else shares, by list; the server names
 * one once, and cannot swap it while the list is on this device. `unread` are groups whose
 * records this device skipped, and `sharing` is the last sharing key it saw.
 * `ring` keeps verified sharing keys and record checkpoints sealed to this account.
 * `restored` lets only the restoring device take older versions of its own lists until rewritten.
 */
export type TaskiesState = {
  cursor: number;
  vault?: string;
  form?: string;
  shares?: Record<string, Share>;
  joined?: Record<string, string>;
  unread?: string[];
  sharing?: SharingSeen;
  ring?: string;
  listEvidence?: Record<string, ListEvidence>;
  restored?: boolean;
  databaseRestore?: string[];
  databaseRestoreFiles?: string[];
  restoreReview?: RestoreReview[];
  refusedChanges?: Record<string, string>;
};

/** A shared list as the server describes it. */
export type Share = z.infer<typeof shareSchema>;

const shareSchema = sharedListSchema.omit({ id: true });
const groupsSchema = z.record(z.string(), z.string());
const listEvidenceSchema = z.object({
  group: z.uuid(),
  feed: z.string().min(1).max(128),
  boundary: z.string().regex(/^\d{1,20}$/),
  sealed: z
    .string()
    .min(1)
    .max(1024 * 1024),
  kid: z.string().min(1),
});
export type ListEvidence = z.infer<typeof listEvidenceSchema>;

const restoreReviewSchema = z.object({
  list: z.string(),
  name: z.string(),
  members: z.array(z.string()),
});
export type RestoreReview = z.infer<typeof restoreReviewSchema>;

function* pushBatches(changes: PushChange[]): Generator<PushChange[], void> {
  const maxBytes = syncPushBodyLimit();
  const envelopeBytes = JSON.stringify({ cursor: Number.MAX_VALUE, push: [] }).length;
  const encoder = new TextEncoder();
  let bytes = envelopeBytes;
  let batch: PushChange[] = [];
  for (const change of changes) {
    const size = encoder.encode(JSON.stringify(change)).byteLength + 1;
    if (size + envelopeBytes > maxBytes) {
      throw new SyncError("A change is too large to sync.", "error");
    }
    if (batch.length === MAX_PUSH || bytes + size > maxBytes) {
      yield batch;
      batch = [];
      bytes = envelopeBytes;
    }
    bytes += size;
    batch.push(change);
  }
  if (batch.length) yield batch;
}

const CONTENT = new Set<string>(KINDS);

export function readState(state: unknown): TaskiesState {
  const value = (state ?? {}) as Partial<TaskiesState>;
  const cursor = typeof value.cursor === "number" && value.cursor >= 0 ? value.cursor : 0;
  const result: TaskiesState = { cursor };
  if (typeof value.vault === "string" && value.vault) result.vault = value.vault;
  if (typeof value.form === "string" && value.form) result.form = value.form;
  const shares = z.record(z.string(), shareSchema).safeParse(value.shares).data;
  if (shares) result.shares = shares;
  const joined = groupsSchema.safeParse(value.joined).data;
  if (joined) result.joined = joined;
  const unread = z.array(z.string()).safeParse(value.unread).data;
  if (unread?.length) result.unread = unread;
  const sharing = sharingSeenSchema.safeParse(value.sharing).data;
  if (sharing) result.sharing = sharing;
  if (typeof value.ring === "string" && value.ring) result.ring = value.ring;
  const evidence = z.record(z.string(), listEvidenceSchema).safeParse(value.listEvidence).data;
  if (evidence) result.listEvidence = evidence;
  if (value.restored === true) result.restored = true;
  const databaseRestore = z.array(z.string()).safeParse(value.databaseRestore).data;
  if (databaseRestore) result.databaseRestore = databaseRestore;
  const databaseRestoreFiles = z.array(z.string()).safeParse(value.databaseRestoreFiles).data;
  if (databaseRestoreFiles?.length) result.databaseRestoreFiles = databaseRestoreFiles;
  const restoreReview = z.array(restoreReviewSchema).safeParse(value.restoreReview).data;
  if (restoreReview) result.restoreReview = restoreReview;
  const refusedChanges = z.record(z.string(), z.string()).safeParse(value.refusedChanges).data;
  if (refusedChanges) result.refusedChanges = refusedChanges;
  return result;
}

export function joinedLists(state: TaskiesState): string[] {
  return [
    ...new Set([
      ...Object.keys(state.joined ?? {}),
      ...Object.entries(state.shares ?? {}).flatMap(([id, share]) =>
        share.role === "owner" ? [] : [id]
      ),
    ]),
  ];
}

/** True once a run has read the account's vault. */
export function encrypted(state: unknown): boolean {
  return readState(state).vault !== undefined;
}

/** The cached key when it opens the account's vault. */
export function usableKey(state: unknown, key: DataKey | undefined): DataKey | undefined {
  const kid = readState(state).vault;
  return key && kid !== undefined && key.kid === kid ? key : undefined;
}

/** What `standing` compares an older vault with: only while only the person's devices can open. */
export function seenEpoch(memory: Memory): number | null {
  return memory?.access === "end_to_end" ? memory.epoch : null;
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

/** A failed answer as a `SyncError`, with a retry delay for rate limits and database waits. */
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
  if (response.status === 503 && body?.code === "DATABASE_BUSY") {
    const delay = Math.min(60_000, Math.max(1000, retryAfter(response, body.details)));
    return new SyncError(text, "error", delay);
  }
  return new SyncError(text, "error");
}

const FORGED =
  "The encryption keys on the server are older than, or do not match, this device's key, so sync is stopped for this account.";

const UNPROVEN =
  "The server says that your encryption key was replaced, but this device cannot check that. Sync is stopped until you confirm it in Settings, Accounts.";

const OLDER_SERVER =
  "The server has an older copy of your data than this device. If nobody restored a backup, somebody may be trying to undo changes. Sync is stopped until you confirm it in Settings, Accounts.";

const OTHER_SHARING_KEY = "The sharing keys on the server are under another key of this account.";

const STARTED_OVER =
  "This account was started over on the server, which deleted what it stored. Sync is stopped until you confirm it in Settings, Accounts.";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const UNREADABLE = "The file could not be decrypted: it is damaged or was changed.";

const LOCKED = "Locked: only your devices can open this account.";

/** The server's codes for a record in the wrong form (`docs/e2ee.md`, "Server Rules"). */
const FORM_CODES = new Set([
  "ENCRYPTION_REQUIRED",
  "ENCRYPTION_KEY_REPLACED",
  "ENCRYPTION_NOT_SET_UP",
]);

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
      return await accountRequest(this.fetcher, input, init, TRANSFER_REQUEST_TIMEOUT_MS);
    } catch {
      throw new SyncError("The server cannot be reached.", "offline");
    }
  }

  /** Stores a file as it is. Resolves `false` while the server lacks the record. */
  async put({ account, secret }: FileInput, id: string, file: Blob) {
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const headers: Record<string, string> = {
      authorization: `Bearer ${secret}`,
      "content-type": "application/octet-stream",
    };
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

  private async fileKey(input: FileInput, attachment: Attachment, key: DataKey): Promise<DataKey> {
    if (!input.attachmentRecord) throw new SyncError(UNREADABLE, "error");
    const envelope = input.attachmentRecord;
    const holder =
      key.kid === envelope.kid
        ? key
        : olderKeys(key, await this.vault.retired(input)).find(({ kid }) => kid === envelope.kid);
    try {
      if (!holder) throw new Error(UNREADABLE);
      const record = openRecord(holder, "attachments", attachment.id, envelope) as Attachment & {
        key?: unknown;
      };
      if (record.sha256 !== attachment.sha256 || record.size !== attachment.size)
        throw new Error(UNREADABLE);
      return importFileKey(fileKeyText(record.key));
    } catch {
      throw new SyncError(UNREADABLE, "error");
    }
  }

  async upload(input: FileInput & { attachment: Attachment; file: Blob }): Promise<boolean> {
    const { attachment, file, key } = input;
    if (!key) throw new SyncError(LOCKED, "locked");
    // Encrypted before it leaves the device. Its chunks carry their own checks.
    await loadCrypto();
    const fileKey = await this.fileKey(input, attachment, key);
    return this.put(input, attachment.id, await sealFile(fileKey, attachment.id, file));
  }

  async download(input: FileInput & { attachment: Attachment }): Promise<Blob> {
    const { attachment, key } = input;
    const file = await this.get(input, attachment.id);
    if (!file) throw new SyncError("The server does not have this file yet.", "error");
    if (!key) throw new SyncError(LOCKED, "locked");
    await loadCrypto();
    const owner = await this.fileKey(input, attachment, key);
    try {
      const opened = await openFile(owner, attachment.id, file);
      // Whoever has a replaced key can make such a file, but not its record.
      if ((await digest(opened)) === attachment.sha256.toLowerCase()) return opened;
    } catch {
      // A later chunk was changed or cut off.
    }
    throw new SyncError(UNREADABLE, "error");
  }
}

/** What a record's data says, and whether the server has it in the current form. */
type Opened = { data: unknown; current: boolean };

/** A record to write back in the current form: its data, and the version it was read at. */
type Repair = { kind: Kind; id: string; data: unknown; updatedAt: number; base: number };

/** Keeps errors about malformed file keys independent of their contents. */
function fileKeyText(key: unknown): string {
  if (typeof key !== "string") throw new Error(UNREADABLE);
  return key;
}

/** One run's work and results. */
class Run {
  readonly remote: Change = {};
  readonly observed = new Map<string, boolean>();
  readonly readable = new Set<string>();
  /** New `seq` by outbox key. */
  readonly seqs = new Map<string, number>();
  readonly done: string[] = [];
  private readonly accepted = new Set<string>();
  readonly warnings: string[] = [];
  /** Changes the server refused as invalid, by outbox key, with the message. */
  readonly invalid = new Map<string, string>();
  /** What this run sent, before it was encrypted, by outbox key. */
  readonly pushed = new Map<string, unknown>();
  /** The vault changed since this run read it: refused changes go out again. */
  formChanged = false;
  /** Whether the key is the vault's current one, as read last: nothing goes out before. */
  ready = false;
  /** What to remember of the vault, once ready. */
  memory: Memory = null;
  /** The vault as this run last read it, `undefined` before reading. */
  header: VaultHeader | undefined;
  /** The key was not on this device before the run. */
  unlocked = false;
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
  /** Confirmed sealed attachments, including any changes from this run. */
  private readonly attachments = new Map<string, Envelope>();
  private readonly deletedAttachments = new Set<string>();
  private readonly unchangedAttachments = new Set<string>();
  readonly restoredAttachments = new Set<string>();
  /** A record could not be written back: the next run looks again. */
  incomplete = false;
  followUp = false;
  /** A record was refused because its group is not the one of its list. */
  misplaced = false;
  private readonly disputedLists = new Set<string>();
  rereadOwnedList = false;
  /** The account's sharing keys, once the run needs them. */
  groups: Groups | undefined;
  retired: RetiredKey[] = [];
  private extraGroups: Promise<void> | undefined;
  /** Lists that are the account's own, whatever the server says about them. */
  private readonly mine: Set<string>;
  /** Lists on this device, whose group stays the one they came with. */
  private readonly present: Set<string>;
  private readonly copies = new Map<Kind, Map<string, object>>();
  private readonly staged = new Map<string, object | null>();
  private readonly listNames: Map<string, string>;
  /** What members see of a record this run sent to somebody else's list, by outbox key. */
  private readonly views = new Map<string, unknown>();

  constructor(
    readonly account: string,
    readonly state: TaskiesState,
    public key: DataKey | undefined,
    private readonly snapshot: RunInput["snapshot"],
    private readonly attachmentRecords: RunInput["attachmentRecords"]
  ) {
    const accounts = projectAccounts(snapshot.projects);
    const own = snapshot.projects.filter(({ id }) => accounts.get(id) === account);
    this.present = new Set(own.map(({ id }) => id));
    this.listNames = new Map(own.map(({ id, name }) => [id, name]));
    this.mine = new Set([...this.present].filter((id) => !this.joined(id)));
  }

  /** Only the person can open the account here: it must wait for them. */
  get locked(): boolean {
    return !this.ready;
  }

  /** The key everything is written under. */
  get target(): DataKey | undefined {
    return this.ready ? this.key : undefined;
  }

  /**
   * This device found everything in the current form before. A record in another form is then not
   * a leftover: somebody without the current key made it, so it is refused.
   */
  get settled(): boolean {
    return (
      this.target !== undefined &&
      this.state.form === this.target.kid &&
      !this.state.databaseRestore
    );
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
    if (!("sealed" in data) && !("shared" in data)) return this.foreign(kind);
    if (isShared(data)) return this.openShared(kind, id, data);
    if (!isEnvelope(data)) return undefined;
    const key = this.holder(kind, data.kid);
    if (!key) return undefined;
    let opened: unknown;
    try {
      opened = openRecord(key, kind, id, data);
    } catch {
      return this.damaged(kind);
    }
    try {
      if (kind === "attachments") {
        const { key: fileKey, ...metadata } = opened as Record<string, unknown>;
        importFileKey(fileKeyText(fileKey));
        opened = metadata;
      }
      checkSyncRecord(kind, opened, id);
    } catch {
      const { projectId } = (opened ?? {}) as { projectId?: unknown };
      this.invalidRecord(kind, kind === "projects" ? id : projectId);
      return undefined;
    }
    const list = listOf(kind, opened as object);
    if (list !== undefined && list !== INBOX) return this.damaged(kind);
    return { data: opened, current: key === this.target };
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
    this.rereadOwnedList ||= this.disputedLists.has(list);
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
    if (list === undefined || list === INBOX) return undefined;
    if (this.joined(list)) return this.state.joined?.[list];
    return this.groups && listGroup(this.groups.user, list);
  }

  ownedGroups(): Map<string, string> {
    return new Map(
      [...this.mine].flatMap<[string, string]>((list) => {
        const group = this.groupOf(list);
        return group ? [[list, group]] : [];
      })
    );
  }

  async prepareOwnedGroups(lists: string[]): Promise<void> {
    if (!this.groups) return;
    const owned = lists.filter((list) => list !== INBOX && this.mine.has(list));
    for (const batch of chunks(owned, MAX_PUSH)) await this.groups.ensureOwnedLists(batch);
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
    try {
      if (!this.groups) throw new GroupError("The keys of shared lists cannot be read now.");
      const { key, outdated } = await this.sharedKey(this.groups, data);
      const parts = this.readParts(kind, id, { data, key, own });
      if (!parts) return undefined;
      const { record, claims } = parts;
      if (outdated && this.refuseOutdated(kind, id, { data, record })) return undefined;
      if (claims) this.claim(id);
      return {
        data: kind === "projects" ? { ...record, inbox: false } : record,
        current: this.inForm(data, own),
      };
    } catch (error) {
      if (!isGroupProblem(error)) throw error;
      if (!this.joined(data.list) && (this.state.restored || !this.settled)) this.incomplete = true;
      this.skip(data.group, error);
      return undefined;
    }
  }

  private readParts(
    kind: Kind,
    id: string,
    { data, key, own }: { data: SharedEnvelope; key: DataKey; own?: DataKey }
  ) {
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
      const expected = this.groupOf(data.list);
      const claims =
        kind === "projects" &&
        id === data.list &&
        this.groups !== undefined &&
        group === data.group &&
        data.group === listGroup(this.groups.user, id);
      if (!claims && (expected !== data.group || (kind === "projects" && !this.joined(id)))) {
        this.misplaced = true;
        this.disputedLists.add(data.list);
        return undefined;
      }
      return { record, claims };
    } catch {
      return this.damaged(kind);
    }
  }

  private restoring(list: string): boolean {
    return (
      this.state.databaseRestore !== undefined ||
      (this.state.restored === true && !this.joined(list))
    );
  }

  private local(kind: Kind, id: string): object | undefined {
    const key = syncKey(this.account, kind, id);
    if (this.staged.has(key)) return this.staged.get(key) ?? undefined;
    return this.original(kind, id);
  }

  private original(kind: Kind, id: string): object | undefined {
    let copies = this.copies.get(kind);
    if (!copies) {
      copies = new Map(this.snapshot[kind].map((row) => [row.id, row]));
      this.copies.set(kind, copies);
    }
    return copies.get(id);
  }

  private async sharedKey(groups: Groups, data: SharedEnvelope) {
    try {
      return this.findSharedKey(groups, data);
    } catch (error) {
      if (!isVaultError(error, "OtherKey")) throw error;
    }
    this.extraGroups ??= groups.read();
    await this.extraGroups;
    try {
      return this.findSharedKey(groups, data);
    } catch (error) {
      if (!isVaultError(error, "OtherKey")) throw error;
      throw new GroupError("The key of a shared list could not be opened.");
    }
  }

  private findSharedKey(groups: Groups, { group, shared }: SharedEnvelope) {
    try {
      return { key: groups.admitRecord(group, shared.kid), outdated: false };
    } catch (error) {
      if (!isVaultError(error, "OtherKey")) throw error;
      return { key: groups.keyFor(group, shared.kid), outdated: true };
    }
  }

  private refuseOutdated(
    kind: Kind,
    id: string,
    { data, record }: { data: SharedEnvelope; record: object }
  ): boolean {
    if (this.restoring(data.list)) return false;
    // Joining a list gives unchanged records new sequence numbers, even under earlier keys.
    const copy = this.local(kind, id);
    if (
      copy &&
      listOf(kind, copy) === data.list &&
      same(splitShared(kind, copy).shared, splitShared(kind, record).shared)
    )
      return false;
    const name = this.listNames.get(data.list);
    this.warn(
      `A change to the shared list${name ? ` “${name}”` : ""} under a key that was replaced was refused.`
    );
    return true;
  }

  /** Whether a shared list's record is in the form this device would write. */
  private inForm({ list, group, shared }: SharedEnvelope, own: DataKey | undefined): boolean {
    // Its owner's devices take care of a list somebody else shares.
    if (this.joined(list)) return true;
    if (!this.target || this.groupOf(list) !== group) return false;
    if (this.state.restored) {
      try {
        if (shared.kid !== this.groups?.writing(group).kid) return false;
      } catch (error) {
        if (!isGroupProblem(error)) throw error;
        return false;
      }
    }
    return !own || own === this.target;
  }

  /** Keeps the group of each list somebody else shares, as the server names it the first time. */
  private pin(): void {
    const joined = { ...this.state.joined };
    for (const list of Object.keys(joined)) if (!this.present.has(list)) delete joined[list];
    for (const [list, { group, owner }] of Object.entries(this.state.shares ?? {})) {
      if (!group || !this.joined(list)) continue;
      if (joined[list] && joined[list] !== group) {
        this.warn(
          "The server gave a list somebody shares with you another key, which was refused."
        );
        continue;
      }
      if (group !== listGroup(owner, list)) {
        this.warn(
          "The server gave a shared list a key group that does not match its owner and ID."
        );
        continue;
      }
      joined[list] ??= group;
      this.present.add(list);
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
      if (this.state.databaseRestore) {
        const external = response.shares.flatMap(({ id, role }) => (role === "owner" ? [] : [id]));
        const known = new Set([...this.state.databaseRestore, ...external]);
        if (known.size !== this.state.databaseRestore.length)
          this.state.databaseRestore = [...known];
      }
      this.state.shares = Object.fromEntries(
        response.shares
          .filter(({ id }) => id !== INBOX)
          .map(({ id, ...share }) => [id, shareSchema.parse(share)])
      );
      for (const list of this.mine) this.claim(list);
      this.pin();
    }
    const sent = new Map(
      batch.map((row) => [syncKey(this.account, row.kind as Kind, row.id), row])
    );
    for (const accepted of response.accepted) {
      const row = sent.get(syncKey(this.account, accepted.kind as Kind, accepted.id));
      if (row) this.accept(accepted, row.data, row.createIfMissing === true);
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

  private accept(
    accepted: SyncResponse["accepted"][number],
    data: PushChange["data"],
    restored: boolean
  ): void {
    const key = syncKey(this.account, accepted.kind as Kind, accepted.id);
    this.invalid.delete(key);
    this.observe(key, data);
    if (this.state.databaseRestore && data !== null) this.readable.add(key);
    if (accepted.kind === "attachments") {
      this.noteAttachment(key, accepted.id, data);
      if (restored) this.restoredAttachments.add(accepted.id);
    }
    // A copy pulled earlier in this run is older than the change the server just took, unless
    // that copy is what this run wrote back.
    if (!this.repaired.has(key)) {
      forget(this.remote, accepted.kind as Kind, accepted.id);
      this.staged.delete(key);
    }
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
    if (rejected.current) this.observe(key, rejected.current.data);
    if (rejected.reason !== "conflict" || !rejected.current) {
      if (this.repaired.has(key)) this.incomplete = true;
      // Refused because the vault changed since this run read it: the change goes out again, in
      // the new form, next time.
      if (rejected.code && FORM_CODES.has(rejected.code)) this.formChanged = true;
      else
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
    if (this.stopped || !opened) {
      if (this.repaired.has(key)) this.incomplete = true;
      return;
    }
    this.invalid.delete(key);
    remoteRow(this.remote, rejected.kind as Kind, rejected.id, opened.data);
    this.seqs.set(key, seq);
    this.done.push(key);
  }

  /** Opens a record from the server and notes when it is in another form. */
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
    if (this.state.databaseRestore && record !== null) this.readable.add(key);
    this.staged.set(key, record);
    if (kind === "projects" && typeof record?.name === "string")
      this.listNames.set(id, record.name);
    if (opened.current) this.repairs.delete(key);
    else this.repairs.set(key, { kind, id, data: opened.data, updatedAt, base: seq });
    if (kind === "attachments") this.noteAttachment(key, id, data);
    return opened;
  }

  /** Keeps the last sealed attachment through deletion so Undo can open its existing file. */
  private knownAttachment(key: string): Envelope | undefined {
    return this.attachments.get(key) ?? this.attachmentRecords?.get(key);
  }

  /** Lets a pending upload follow another device's rewrite of the same file. */
  private noteAttachment(key: string, id: string, data: unknown): void {
    this.unchangedAttachments.delete(id);
    if (data === null) {
      this.deletedAttachments.add(id);
      const record = this.knownAttachment(key);
      if (record) this.attachments.set(key, record);
      return;
    }
    if (!isEnvelope(data)) return;
    this.attachments.set(key, data);
    if (this.deletedAttachments.has(id)) return;
    const previous = this.attachmentRecords?.get(key);
    const open = (record: Envelope) => {
      const holder = this.keys.find(({ kid }) => kid === record.kid);
      return holder
        ? (openRecord(holder, "attachments", id, record) as Attachment & { key?: string })
        : undefined;
    };
    try {
      const after = open(data);
      if (!after) return;
      const before = previous && open(previous);
      if (
        before?.key &&
        before.key === after.key &&
        before.size === after.size &&
        before.sha256 === after.sha256
      ) {
        this.unchangedAttachments.add(id);
      }
    } catch {
      // The previous copy is unavailable. Its upload approval cannot carry to this revision.
    }
  }

  /** A pulled record, decrypted, into the run's remote changes. */
  private async store(record: SyncRecord): Promise<void> {
    const kind = record.kind as Kind;
    const key = syncKey(this.account, kind, record.id);
    if (this.invalid.has(key)) return;
    this.observe(key, record.data);
    const opened = await this.adopt(kind, record.id, record.data, record.seq, record.updatedAt);
    if (!opened) return;
    this.seqs.set(key, record.seq);
    // An accepted change comes back in a later page while `more` is true: no-op.
    if (this.pushed.has(key) && same(this.pushed.get(key), opened.data)) return;
    remoteRow(this.remote, kind, record.id, opened.data);
  }

  private observe(key: string, data: unknown): void {
    if (!this.state.databaseRestore) return;
    this.observed.set(key, data !== null);
    this.readable.delete(key);
  }

  restoredAttachment(id: string): Attachment | undefined {
    return (
      (this.staged.get(syncKey(this.account, "attachments", id)) as Attachment | null) ?? undefined
    );
  }

  reviewRestoredMembers(): void {
    if (this.memory?.access !== "end_to_end" || this.state.restoreReview) return;
    const lists = new Map([...Object.entries(this.state.joined ?? {}), ...this.ownedGroups()]);
    this.state.restoreReview = [...lists].flatMap(([list, id]) => {
      const group = this.groups?.group(id);
      if (!group?.accepted || group.private) return [];
      return [
        {
          list,
          name: this.listNames.get(list) ?? list,
          members: group.people.map(({ account }) => account),
        },
      ];
    });
  }

  /**
   * What to send for a record's data: an envelope. `undefined` when it must not go out: the key
   * of its list cannot be used now.
   */
  outgoing(kind: Kind, id: string, data: unknown, isNew = false): PushChange["data"] | undefined {
    if (this.locked) throw new SyncError(LOCKED, "locked");
    const key = this.target;
    if (data === null) return null;
    const list = listOf(kind, data as object);
    const group = this.groupOf(list);
    if (!key) throw new SyncError(LOCKED, "locked");
    if (kind === "attachments") {
      const { key: _, ...metadata } = data as Attachment & { key?: unknown };
      data = this.withFileKey(id, metadata, key, isNew);
    }
    if (!list || list === INBOX) return sealRecord(key, kind, id, data) as PushChange["data"];
    if (!group) return undefined;
    let held: DataKey;
    try {
      if (!this.groups) throw new GroupError("The keys of shared lists cannot be read now.");
      held = this.groups.writing(group);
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
    } else if (kind === "projects" || Object.keys(own).length) {
      const mine = kind === "projects" ? { ...own, group } : own;
      sealed.own = sealPart(key, "own", kind, id, mine);
    }
    return sealed as PushChange["data"];
  }

  /** Reuses the confirmed file key across record changes and account-key replacements. */
  private withFileKey(
    id: string,
    data: Attachment,
    key: DataKey,
    isNew: boolean
  ): Attachment & { key: string } {
    const record = syncKey(this.account, "attachments", id);
    const sealed = this.knownAttachment(record);
    if (!sealed) {
      if (!isNew) throw new SyncError(UNREADABLE, "error");
      return { ...data, key: newFileKey() };
    }
    let holder = this.keys.find(({ kid }) => kid === sealed.kid);
    if (!holder) {
      // Tombstones can outlive a completed rotation. Use retired keys only for this local copy.
      holder = olderKeys(key, this.retired).find(({ kid }) => kid === sealed.kid);
    }
    if (!holder) throw new SyncError(UNREADABLE, "error");
    const saved = openRecord(holder, "attachments", id, sealed) as Attachment & { key?: string };
    if (!saved.key) throw new SyncError(UNREADABLE, "error");
    if (saved.sha256 !== data.sha256 || saved.size !== data.size) {
      throw new SyncError("A replacement file needs a new attachment.", "error");
    }
    return { ...data, key: saved.key };
  }

  /** The changes that write the noted records back in the current form. */
  rewrites(): PushChange[] {
    const push: PushChange[] = [];
    for (const [key, { kind, id, data, updatedAt, base }] of this.repairs) {
      if (this.invalid.has(key)) {
        this.incomplete = true;
        continue;
      }
      const sent = this.outgoing(kind, id, data);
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
    const done = this.done.filter((id) => !this.invalid.has(id));
    for (const message of this.invalid.values()) this.warn(message);
    if (this.invalid.size) this.state.refusedChanges = Object.fromEntries(this.invalid);
    else delete this.state.refusedChanges;
    const meta: SyncMeta[] = [...this.seqs].map(([id, seq]) => {
      const attachmentRecord = this.attachments.get(id);
      return attachmentRecord ? { id, seq, attachmentRecord } : { id, seq };
    });
    return {
      state: { ...this.state },
      remote: this.remote,
      meta,
      done,
      accepted: this.accepted,
      unchangedAttachments: this.unchangedAttachments,
      ...(this.restoredAttachments.size
        ? { restoredAttachments: [...this.restoredAttachments] }
        : {}),
      revived: this.revived,
      warnings: this.warnings,
      ...(this.formChanged ? { formChanged: true } : {}),
      ...(this.locked ? { locked: true } : {}),
      ...(this.incomplete ? { incomplete: true } : {}),
      ...(this.followUp ? { followUp: true } : {}),
      ...(this.header ? { vault: this.header } : {}),
      ...(this.unlocked && this.key ? { key: this.key } : {}),
      ...(this.memory ? { memory: this.memory } : {}),
      ...(this.groups?.access === "end_to_end" ? { sharing: this.groups.status } : {}),
    };
  }
}

export class TaskiesAdapter implements Adapter {
  readonly files: TaskiesFiles;
  readonly vault: TaskiesVault;
  private readonly sharing: SharingRoutes;
  /** The sharing keys of each account, open while the app runs. */
  private readonly held = new Map<string, Groups>();
  private readonly readers = new Map<string, Groups>();
  private readonly expectedRing = new Map<string, string>();
  /** Accounts whose server copy of the key was checked since the app started. */
  private readonly checked = new Set<string>();

  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {
    this.vault = new TaskiesVault(fetcher);
    this.sharing = new SharingRoutes(fetcher);
    this.files = new TaskiesFiles(fetcher, this.vault);
  }

  async run(input: RunInput): Promise<RunOutput> {
    const { account, secret, key } = input;
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    const run = new Run(
      account.id,
      readState(account.state),
      key,
      input.snapshot,
      input.attachmentRecords
    );
    for (const { entry } of input.changes) {
      const reason = run.state.refusedChanges?.[entry.id];
      if (reason) run.invalid.set(entry.id, reason);
    }
    await this.readVault(input, run);
    // Never push plaintext, never store what cannot be read: wait for the person.
    if (run.locked) return run.output();
    const { state } = run;
    await this.keepServerCopy(input, run);
    await this.readListKeys(input, run);
    if (run.locked) return run.output();
    const owned = run.ownedGroups();
    // A confirmed list can still be on this device after Start Over. Its old group may
    // survive for others, so only newly bound lists get a group before an ordinary sync.
    await run.prepareOwnedGroups(
      [...owned.keys()].filter((list) => !input.meta.has(syncKey(run.account, "projects", list)))
    );
    run.groups?.beforeRecords([...owned.values()]);
    if (state.databaseRestore || state.restored || (state.vault && state.form !== state.vault))
      this.reread(run);
    await this.exchange(input, run, this.changes(input, run));
    if (!run.locked && run.rereadOwnedList) {
      this.reread(run);
      await this.exchange(input, run, []);
    }
    if (!run.locked) await this.repair(input, run);
    if (state.databaseRestore && !run.locked && !run.incomplete && !run.formChanged) {
      run.reviewRestoredMembers();
    }
    if (!run.locked) await this.settle(run);
    if (state.databaseRestore && run.target && !run.incomplete && !run.formChanged) {
      await this.recoverMissing(input, run, state.databaseRestore);
    }
    run.incomplete ||= this.groupRewritePending(run, owned.values());
    if (!run.locked && !run.incomplete && !run.formChanged) {
      const unread = new Set(state.unread);
      const readable = this.readableLists(state, run.ownedGroups(), run.groups);
      run.groups?.afterRecords(readable.filter((id) => !unread.has(id)));
      delete state.restored;
      delete state.databaseRestore;
      if (!state.restoreReview?.length) delete state.restoreReview;
      state.form = state.vault;
    }
    for (const { entry } of input.changes) {
      if (run.invalid.has(entry.id)) {
        forget(run.remote, entry.kind, entry.record);
        run.seqs.delete(entry.id);
      }
    }
    if (run.groups) {
      state.ring = run.groups.seal();
      this.expectedRing.set(account.id, state.ring);
      state.sharing = run.groups.seen;
    }
    return run.output();
  }

  private readableLists(
    state: TaskiesState,
    owned: Map<string, string>,
    groups?: Groups
  ): string[] {
    // An invitation can expose a key before Taskies makes its records visible.
    const joined = Object.entries(state.joined ?? {}).flatMap(([list, id]) =>
      state.shares?.[list] && state.shares[list].role !== "owner" ? [id] : []
    );
    return [...new Set([...owned.values(), ...joined])].filter((id) => groups?.group(id)?.accepted);
  }

  private groupRewritePending(run: Run, owned: Iterable<string>): boolean {
    if (!run.state.restored && run.settled) return false;
    const unread = new Set(run.state.unread);
    for (const id of owned) {
      if (unread.has(id) || (run.groups?.group(id) && !run.groups.available(id))) return true;
    }
    return false;
  }

  /** Forgets the open sharing keys of an account, which this device locks or removes. */
  forget(account: string): void {
    this.closeReader(account);
    this.held.get(account)?.free();
    this.held.delete(account);
    this.expectedRing.delete(account);
    this.checked.delete(account);
  }

  private closeReader(account: string): void {
    this.readers.get(account)?.free();
    this.readers.delete(account);
  }

  private reread(run: Run): void {
    run.misplaced = false;
    run.state.cursor = 0;
  }

  /** The sharing keys of an account this device can unlock with `key`. */
  async groups(
    input: VaultInput,
    key: DataKey,
    access: Access,
    allowOffline = false
  ): Promise<Groups> {
    const state = readState(input.account.state);
    try {
      const groups = await this.holdGroups(input, key, access, state);
      await groups.read();
      return groups;
    } catch (error) {
      if (
        allowOffline &&
        error instanceof SyncError &&
        error.status === "offline" &&
        state.sharing &&
        state.ring &&
        state.vault === key.kid
      ) {
        const { id } = input.account;
        const cached = this.readers.get(id);
        if (
          cached?.key.kid === key.kid &&
          cached.access === access &&
          same(cached.seen, state.sharing) &&
          cached.seal() === state.ring
        ) {
          return cached;
        }
        const reader = Groups.cached(
          this.sharing,
          input,
          key,
          access,
          state.sharing,
          state.ring,
          error
        );
        this.closeReader(id);
        this.readers.set(id, reader);
        return reader;
      }
      if (isVaultError(error, "OtherKey")) throw new GroupUnavailable(OTHER_SHARING_KEY);
      if (isVaultError(error, "Restored") || isVaultError(error, "Rollback")) {
        throw new UnprovenError(OLDER_SERVER, false, isVaultError(error, "Restored"));
      }
      throw error;
    }
  }

  private async holdGroups(
    input: VaultInput,
    key: DataKey,
    access: Access,
    state: TaskiesState,
    retired?: RetiredKey[]
  ): Promise<Groups> {
    const { id } = input.account;
    const held = this.held.get(id);
    // If saving the records failed, a mark advanced by that run cannot be reused.
    if (
      held?.key.kid === key.kid &&
      held.access === access &&
      this.expectedRing.get(id) === state.ring
    ) {
      held.refresh(input);
      return held;
    }
    await loadCrypto();
    const groups = await Groups.load(
      this.sharing,
      input,
      key,
      access,
      state.sharing,
      state.ring,
      retired
    );
    if (access === "end_to_end" && state.databaseRestore && !state.sharing) {
      try {
        await groups.acceptRestore();
      } catch (error) {
        groups.free();
        throw error;
      }
    }
    const reader = this.readers.get(id);
    if (reader && (reader.key.kid !== key.kid || reader.access !== access)) this.closeReader(id);
    held?.free();
    this.held.set(id, groups);
    if (state.ring === undefined) this.expectedRing.delete(id);
    else this.expectedRing.set(id, state.ring);
    return groups;
  }

  private async readListKeys(input: RunInput, run: Run): Promise<void> {
    const state = run.state;
    const opened = async () => {
      if (!run.key || !run.memory || run.locked) return;
      const groups = await this.holdGroups(input, run.key, run.memory.access, state, run.retired);
      await groups.read();
      return groups;
    };
    try {
      try {
        run.groups = await opened();
      } catch (error) {
        if (!isVaultError(error, "OtherKey")) throw error;
        await this.readVault(input, run);
        run.groups = await opened();
      }
    } catch (error) {
      if (isVaultError(error, "Restored") || isVaultError(error, "Rollback")) {
        const restored = isVaultError(error, "Restored");
        if (run.memory?.access !== "server") throw new UnprovenError(OLDER_SERVER, false, restored);
        if (restored)
          state.databaseRestore = [
            ...new Set([...(state.databaseRestore ?? []), ...joinedLists(state)]),
          ];
        this.forget(input.account.id);
        delete state.ring;
        delete state.sharing;
        this.reread(run);
        if (restored) await this.readVault(input, run);
        run.groups = await opened();
      } else if (isVaultError(error, "OtherKey")) {
        throw new GroupError(OTHER_SHARING_KEY);
      } else if (
        isGroupProblem(error) ||
        isVaultError(error, "Forged") ||
        isVaultError(error, "Damaged")
      ) {
        if (
          input.snapshot.projects.some(({ account }) => account === input.account.id) ||
          state.unread
        )
          run.warn(message(error));
      } else {
        throw error;
      }
    }
    if (!run.groups || !state.unread) return;
    const unread = state.unread.filter((id) => !run.groups?.available(id));
    if (unread.length !== state.unread.length) this.reread(run);
    if (unread.length) state.unread = unread;
    else delete state.unread;
  }

  private async recoverMissing(
    input: RunInput,
    run: Run,
    previouslyJoined: string[]
  ): Promise<void> {
    const joined = new Set([...previouslyJoined, ...joinedLists(run.state)]);
    const levels = missingAfterRestore(input, joined, run.observed, run.readable);
    const prepared = new Set(run.state.databaseRestoreFiles);
    const files = new Set(prepared);
    let exclusions = run.state.databaseRestore;
    let external = joinedRestoreRecords(input, joined);
    await this.resumeRestoreFiles(input, run, files, levels);
    for (const candidates of levels) {
      for (const batch of chunks(candidates, MAX_PUSH)) {
        const lists = batch.flatMap(({ kind, row }) =>
          kind === "projects" && input.stillRestorable?.(kind, row) !== false ? [row.id] : []
        );
        await run.prepareOwnedGroups(lists);
        const staged: { candidate: RestoreCandidate; change: PushChange }[] = [];
        for (const candidate of batch) {
          const change = await this.restoreChange(input, run, candidate, prepared, files);
          if (change) staged.push({ candidate, change });
        }
        if (exclusions !== run.state.databaseRestore) {
          exclusions = run.state.databaseRestore;
          external = joinedRestoreRecords(input, new Set(exclusions));
        }
        const push = staged.flatMap(({ candidate: { kind, row, dependencies }, change }) => {
          const key = syncKey(run.account, kind, row.id);
          if (
            external.has(key) ||
            dependencies.some((id) => external.has(id)) ||
            input.stillRestorable?.(kind, row) === false
          )
            return [];
          run.pushed.set(key, row);
          return [change];
        });
        if (push.length) await this.exchange(input, run, push);
        if (run.locked || run.formChanged) break;
      }
      if (run.locked || run.formChanged) break;
    }
    for (const id of run.restoredAttachments) files.delete(id);
    if (files.size) {
      run.state.databaseRestoreFiles = [...files];
      run.incomplete = true;
    } else delete run.state.databaseRestoreFiles;
  }

  private async resumeRestoreFiles(
    input: RunInput,
    run: Run,
    files: Set<string>,
    levels: RestoreCandidate[][]
  ): Promise<void> {
    if (!files.size) return;
    const missing = new Set(
      levels.flat().flatMap(({ kind, row }) => (kind === "attachments" ? [row.id] : []))
    );
    const local = new Map(input.snapshot.attachments.map((row) => [row.id, row]));
    for (const id of files) {
      if (missing.has(id)) continue;
      const attachment = local.get(id);
      const current = run.restoredAttachment(id);
      const key = syncKey(run.account, "attachments", id);
      if (
        attachment &&
        current &&
        run.readable.has(key) &&
        run.readable.has(syncKey(run.account, "tasks", current.taskId)) &&
        attachment.taskId === current.taskId &&
        attachment.size === current.size &&
        attachment.sha256 === current.sha256
      ) {
        if (input.stillRestorable?.("attachments", attachment) === false) {
          files.delete(id);
          continue;
        }
        if (!(await input.restoreFileAvailable?.(attachment))) continue;
        run.restoredAttachments.add(id);
      } else if (!run.readable.has(key) && run.observed.get(key) === true) {
        continue;
      }
      files.delete(id);
    }
  }

  private async restoreChange(
    input: RunInput,
    run: Run,
    { kind, row, dependencies }: RestoreCandidate,
    prepared: ReadonlySet<string>,
    files: Set<string>
  ): Promise<PushChange | undefined> {
    if (
      dependencies.some((id) => !run.readable.has(id)) ||
      input.stillRestorable?.(kind, row) === false
    )
      return;
    if (kind === "attachments") {
      if (!(await input.restoreFileAvailable?.(row as Attachment))) {
        run.warn(
          "Some attachment records were kept locally because their file bytes could not be uploaded."
        );
        run.incomplete = true;
        return;
      }
      if (!prepared.has(row.id)) {
        // Commit the upload intent before the server can accept the restored record.
        files.add(row.id);
        run.followUp = true;
        return;
      }
    }
    const data = run.outgoing(kind, row.id, row, true);
    if (!data) {
      run.incomplete = true;
      return;
    }
    const updatedAt = typeof row.updatedAt === "number" ? row.updatedAt : input.now;
    return { kind, id: row.id, data, base: null, createIfMissing: true, updatedAt };
  }

  /**
   * Once per account while the app runs, and only while the server can open it: gives the server
   * its copy of the key again if it lost it, which only a device that holds the key can do.
   */
  private async keepServerCopy({ account, secret }: RunInput, run: Run): Promise<void> {
    const { key, header, memory } = run;
    if (!key || !header || memory?.access !== "server" || this.checked.has(account.id)) return;
    const input = { account, secret };
    const pair = deviceKey();
    try {
      await this.vault.open(input, pair.publicKey);
    } catch (error) {
      if (!refused(error, "SERVER_KEY_LOST")) throw error;
      const [server, user] = [await this.vault.serverKey(input), await this.sharing.me(input)];
      await this.vault.restoreServerKey(input, repairServerKey(header, key, server, user));
    } finally {
      pair.free();
    }
    this.checked.add(account.id);
  }

  /** Takes the keys of the account's own lists from people who left them or were removed. */
  private async settle(run: Run): Promise<void> {
    const { groups, state } = run;
    if (!groups || !run.target) return;
    const peopleByGroup = new Map<string, Set<string>>();
    for (const [list, group] of run.ownedGroups()) {
      const share = state.shares?.[list];
      peopleByGroup.set(group, new Set(share?.role === "owner" ? (share.people ?? []) : []));
    }
    try {
      const changed = await groups.settle(peopleByGroup);
      if (changed && run.incomplete) run.followUp = true;
    } catch (error) {
      if (!isGroupProblem(error)) throw error;
      run.warn(`The key of a shared list could not be replaced yet. ${message(error)}`);
    }
  }

  /**
   * Reads the account's vault and applies what it means (`docs/e2ee.md`, "What a Device Does").
   * Throws when the server cannot be trusted with anything: it went back in time, changed the
   * vault, or cannot prove that the held key ended.
   */
  private async readVault({ account, secret, memory = null }: RunInput, run: Run): Promise<void> {
    const { state } = run;
    const input = { account, secret };
    await loadCrypto();
    const [current, retired] = await Promise.all([
      this.vault.get(input),
      this.vault.retired(input),
    ]);
    let header = current;
    let created = false;
    let key = run.key;
    const stand = () => {
      try {
        return standing(key, memory, header, retired);
      } catch (error) {
        if (isVaultError(error, "Unproven")) throw new UnprovenError(UNPROVEN);
        if (isVaultError(error, "StartedOver")) throw new UnprovenError(STARTED_OVER, true);
        throw new SyncError(FORGED, "error");
      }
    };
    let stood = stand();
    if (stood.standing === "create") {
      const made = await this.createVault(input, memory, key);
      header = made.header;
      key = made.key;
      created = made.created;
      stood = stand();
    }
    if (stood.standing === "ask_server" && header) {
      const given = await this.askServer(input, memory, header);
      if (given) {
        key = given;
        stood = stand();
      }
    }
    run.header = header;
    run.ready = stood.standing === "ready" && key !== undefined;
    if (stood.standing !== "ready" || !header || !key) return;
    run.unlocked ||= key !== run.key;
    run.key = key;
    run.memory = stood.memory;
    const replaced = retired.some((ended) => ended.kid === state.vault && ended.nextKid);
    // Only a holder of the key can replace it, so what it said about the lists still holds.
    if (created || (header.kid !== state.vault && !replaced)) {
      delete state.sharing;
      delete state.ring;
    }
    run.retired = retired;
    state.vault = header.kid;
    if (state.form !== state.vault) delete state.form;
    // Once everything is under the current key, a replaced one opens nothing any more.
    run.older = retired.length && !run.settled ? olderKeys(key, retired) : [];
  }

  /**
   * Makes a server-readable vault with the key this device still holds, if any. Another device
   * may make it first, which is what this device then reads.
   */
  private async createVault(
    input: VaultInput,
    memory: Memory,
    held: DataKey | undefined
  ): Promise<{ header: VaultHeader | undefined; key: DataKey | undefined; created: boolean }> {
    const start = await this.vault.next(input);
    if (start === 1 && (await this.vault.endToEndByDefault(input))) {
      throw new EncryptionSetupRequired();
    }
    const [server, user] = await Promise.all([this.vault.serverKey(input), this.sharing.me(input)]);
    const made = createVault(user, server, Math.max(start, (memory?.epoch ?? 0) + 1), held);
    try {
      return { header: await this.vault.create(input, made.vault), key: made.keys, created: true };
    } catch (error) {
      if (!refused(error, "VAULT_EXISTS")) throw error;
      return { header: await this.vault.get(input), key: held, created: false };
    }
  }

  /** The server's copy of the key, or `undefined` when only the person can open the account. */
  private async askServer(
    input: VaultInput,
    memory: Memory,
    header: VaultHeader
  ): Promise<DataKey | undefined> {
    const pair = deviceKey();
    try {
      const sealed = await this.vault.open(input, pair.publicKey);
      return pair.open(memory, header, await this.sharing.me(input), sealed);
    } catch (error) {
      if (refused(error, "VAULT_CLOSED") || refused(error, "SERVER_KEY_LOST")) return undefined;
      if (isVaultError(error, "EndToEnd")) return undefined;
      throw error;
    } finally {
      pair.free();
    }
  }

  /**
   * Pushes in batches and pulls while the server says `more`, until done or locked. A record of
   * a key this run does not know makes it read the vault again: encryption may have been turned
   * on, or its key replaced, meanwhile. What stays unknown after that is skipped.
   */
  private async exchange(input: RunInput, run: Run, push: PushChange[]): Promise<void> {
    const batches = pushBatches(push);
    let next = batches.next();
    let more = false;
    do {
      const batch = next.done ? [] : next.value;
      const response = await this.post(input, run, batch);
      await run.absorb(response, batch);
      more = response.more;
      if (run.stopped) {
        await this.readVault(input, run);
        if (run.locked) return;
        run.stopped = false;
        run.skipUnknown = true;
        more = true;
      }
      next = batches.next();
    } while (more || !next.done);
  }

  /** The outbox changes, encrypted while encryption is on. */
  private changes({ changes, meta }: RunInput, run: Run): PushChange[] {
    const push: PushChange[] = [];
    const sizeLimit = syncRecordDataLimit();
    const encoder = new TextEncoder();
    for (const { entry, data } of changes) {
      const base = meta.get(entry.id) ?? null;
      const sent = run.outgoing(entry.kind, entry.record, data, base === null);
      if (sent === undefined) {
        // Without encryption the account leaves the list, and this device loses it with this run.
        if (!run.target) run.done.push(entry.id);
        continue;
      }
      if (sent !== null && encoder.encode(JSON.stringify(sent)).byteLength > sizeLimit) {
        run.invalid.set(
          entry.id,
          `A change is too large to sync (${sizeLimit / 1024} KiB maximum). Shorten the record and sync again.`
        );
        continue;
      }
      run.pushed.set(entry.id, data);
      const updatedAt = data && typeof data.updatedAt === "number" ? data.updatedAt : entry.at;
      push.push({
        kind: entry.kind,
        id: entry.record,
        data: sent,
        updatedAt,
        base,
        sourceList: entry.sourceList,
      });
    }
    return push;
  }

  /** Writes back the records that the run found in another form. */
  private async repair(input: RunInput, run: Run): Promise<void> {
    const total = run.repairs.size;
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
      for (const batch of chunks(run.rewrites(), MAX_PUSH)) {
        await this.exchange(input, run, batch);
        if (run.locked) return;
        step(batch.length);
      }
    }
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
    const { cursor } = run.state;
    const route = retire ? apiRoutes.syncRetire : apiRoutes.sync;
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
    if (retire && response.status === 413) {
      // The batch is too large to retire atomically. Keep the original in place.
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
