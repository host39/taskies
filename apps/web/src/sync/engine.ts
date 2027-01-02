// The sync engine (`docs/sync.md`, "Client Engine"). It records every local write in the
// outbox, runs each account on its own (a failing account never blocks another), hands the
// account's outbox entries to its adapter, and stores what comes back without an outbox entry
// or an undo step.

import type { TransferContext } from "@rsauth/vault";
import { forgetKept } from "@rsauth/vault/kept";
import {
  type Account,
  type AccountKind,
  type Attachment,
  calendarTitle,
  createAccount,
  deviceSettingsFields,
  moveToAccount,
  type NewAccount,
  type Project,
  revive,
} from "@taskies/wasm";
import { type Collection, loadCaldav } from "@taskies/wasm/caldav";
import {
  type Access,
  checkVault,
  createPrivateVault,
  type Envelope,
  evaluationOptions,
  isRpId,
  isVaultError,
  loadCrypto,
  type Memory,
  memoryPlace,
  passwordSlot,
  type Replacement,
  readCreated,
  securityKeyOptions,
  type Unlocked,
  unlockOptions,
  unlockPassword,
  unlockRecovery,
  unlockSecurityKey,
  type VaultChange,
  type VaultEdit,
  type VaultHeader,
  wrapPassword,
} from "@taskies/wasm/crypto";
import { forgetAssistant } from "@web/assistant/access";
import { newId } from "@web/ids";
import { log } from "@web/logging";
import {
  blobKey,
  type Change,
  checkpointId,
  DESKTOP_SNOOZES,
  type Device,
  type DeviceChange,
  deviceSnapshot,
  isEmpty,
  isRemoteInbox,
  KINDS,
  type Kind,
  NEW_OUTBOX_VERSION,
  type OutboxEntry,
  type ProjectMove,
  type Rows,
  SETTINGS,
  type Secret,
  type Settings,
  type Snapshot,
  type Store,
  type SyncDeviceSnapshot,
  type SyncMeta,
  syncKey,
} from "@web/store/types";
import {
  accountIdentity,
  type Identity,
  identityKey,
  OriginalAccountRequired,
  readIdentity,
  type VaultSignIn,
  vaultAccountName,
} from "@web/sync/account-identity";
import { baseUrl, signOut } from "@web/sync/auth";
import { BrowserKeys } from "@web/sync/browser-keys";
import {
  calendarProjects,
  readState as readCalendars,
  reminderEdits,
  startCalendars,
  unsynced,
} from "@web/sync/caldav";
import { digest } from "@web/sync/digest";
import type { Groups } from "@web/sync/groups";
import { cachedKey, exportedKey, type KeyStore } from "@web/sync/keys";
import { Links } from "@web/sync/links";
import { inspectListCache, type ListCacheAction } from "@web/sync/list-cache";
import { accountsFor, outboxEntries, sharedOrigin } from "@web/sync/outbox";
import { changeVault, newKeys, unlockPassphrase } from "@web/sync/passphrase/stretch";
import { groupOf, isJoined, refusals, roleOf, without } from "@web/sync/shares";
import {
  encrypted,
  joinedLists,
  readState,
  same,
  seenEpoch,
  type TaskiesState,
  usableKey,
} from "@web/sync/taskies";
import { canVerify, finishMove } from "@web/sync/transfers";
import {
  type AccountStatus,
  type Adapter,
  type DataKey,
  EncryptionSetupRequired,
  type Files,
  type Outgoing,
  type Row,
  type RunOutput,
  SyncError,
  UnprovenError,
  type Vault,
  type VaultInput,
} from "@web/sync/types";
import { refused } from "@web/sync/vault";
import { createKey, getKey, rpId } from "@web/sync/webauthn";
import { sameWebdavDataset } from "@web/sync/webdav";
import { pendingGuard, readableRecord, reviewStored } from "@web/workspace/recovery";
import { apply, type RecordChange, type Workspace } from "@web/workspace/workspace";

/** Wait after the last local write before a run. */
export const DEBOUNCE = 2_000;
/** Time between scheduled runs. */
export const INTERVAL = 5 * 60_000;

export type SyncState = {
  accounts: Account[];
  status: Record<string, AccountStatus>;
};

export class UnsentAccountChanges extends Error {
  constructor(
    private readonly account: string,
    private readonly changes: ReadonlyMap<string, number | string>
  ) {
    super(
      `Confirm discarding ${changes.size} unsent ${changes.size === 1 ? "change" : "changes"}.`
    );
  }

  get count(): number {
    return this.changes.size;
  }

  includes(account: string, changes: ReadonlyMap<string, number | string>): boolean {
    return (
      this.account === account &&
      [...changes].every(([id, version]) => this.changes.get(id) === version)
    );
  }
}

type RemovalOptions = { keep: boolean; davx: boolean; reviewed?: UnsentAccountChanges };

export type Options = {
  now?: () => number;
  id?: () => string;
  /** Timers and browser events; tests leave them out and call `run` themselves. */
  schedule?: boolean;
  /** The system's secret store, in the Tauri apps. */
  keys?: KeyStore;
};

function signInChanged(): Error {
  return new Error("This account changed while you were signing in. Reload Taskies and try again.");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The status of an account whose vault needs a key this device lacks. */
const LOCKED: AccountStatus = {
  status: "locked",
  message: "Locked: only your devices can open this account.",
};

/** What the settings page shows of who can open an account, and of this device. */
export type Encryption = {
  /** Who can open the account, once this device has checked its vault. */
  access: Access | undefined;
  unlocked: boolean;
  /** Records or files may not be encrypted with the current key yet. */
  pending: boolean;
};

/** A new key made but not in use yet, and its recovery key. */
export type PendingVaultTransfer = {
  code: string;
  expiresAt: number;
  collect(): Promise<boolean>;
  close(): void;
};

export type PreparedKey = {
  replacement: Replacement;
  recovery: string;
  previous: Pick<VaultHeader, "kid" | "epoch">;
};

export class RecoveryKeyConflict extends Error {
  constructor() {
    super("The vault changed. Make a new recovery key and try again.");
  }
}

export type PreparedRecoveryKey = {
  account: string;
  previous: Pick<VaultHeader, "kid" | "epoch">;
  change: VaultChange;
  header: VaultHeader;
  recovery: string;
};

/**
 * What a sign-in's export key did with the vault's password slot (`docs/e2ee.md`, "Password
 * Slot"): unlocked this device, found the slot stale (the password changed or was reset since it
 * was made), or nothing (no vault, no password slot, or already unlocked).
 */
export type PasswordUnlock = "unlocked" | "stale" | "none";

/** What a new password did with the vault's password slot: wrapped again, stale, or nothing. */
export type PasswordRewrap = "rewrapped" | "stale" | "none";

/** Why the password slot does not unlock, and what to do. */
export const STALE_PASSWORD =
  "Your sign-in password no longer unlocks encryption: it was changed or reset since you set that up. Unlock another way, then replace the password unlock in Settings, Accounts.";
/** The vault refuses a slot set of password slots only (rsauth ADR-016). */
export const ONLY_PASSWORD =
  "Your password cannot be the only way to unlock: a password reset would make it stop working, and nobody could decrypt your data. Keep a passphrase, recovery key, or security key next to it.";
const REAUTH = "Sign in to this account again first.";
const FRESH = "Sign out of this account and in again, then share.";
const CONFLICT = "Another device changed this account's encryption keys. Try again.";
const LAST_SLOT = "The last way to unlock cannot be removed.";
const LAST_RECOVERY =
  "An encrypted account always has a recovery key. Make a new one to replace this one.";
const NO_VAULT = "This account has no encryption key yet. Sync it first.";
const MOVED = "This account's encryption keys changed on the server. Try again.";
const NO_PRF = "This key can't unlock encryption. Try another key or a passkey.";

/** A failed security key step as a message for the user. */
function plaintextAccount(kind: AccountKind): boolean {
  return kind === "caldav" || kind === "webdav" || kind === "davx";
}

function keyProblem(error: unknown): Error {
  if (isVaultError(error, "NoPrf")) return new Error(NO_PRF);
  if (isVaultError(error, "MissingSlot")) {
    return new Error("That key is not set up for this account here.");
  }
  if (isVaultError(error, "WrongSecret"))
    return new Error("That key does not unlock this account.");
  return error instanceof Error ? error : new Error(String(error));
}

function byOrder(accounts: Account[]): Account[] {
  return [...accounts].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
}

/** Leaves the fields that only mean something on this device out of an outgoing record. */
function portable(kind: Kind, row: Row): Row {
  if (kind === "projects") {
    const { account: _, ...rest } = row;
    return rest as Row;
  }
  if (kind === "settings") {
    const rest: Row = { ...row };
    for (const field of deviceSettingsFields()) delete rest[field];
    return rest;
  }
  return row;
}

/**
 * A pulled record as the device stores it: projects join the account, settings keep this
 * device's own fields.
 */
function adopt(kind: Kind, row: Row, account: string, local: Settings): Row {
  if (kind === "projects") return { ...row, account };
  if (kind !== "settings" || row.id !== SETTINGS) return row;
  const settings = { ...row };
  const device: Row = local;
  for (const field of deviceSettingsFields()) {
    if (device[field] === undefined) delete settings[field];
    else settings[field] = device[field];
  }
  return settings;
}

function calendarUrls(account: Account): string[] {
  return readCalendars(account.state).calendars.flatMap(({ state }) => {
    if (!state?.href) return [];
    try {
      return [new URL(state.href, account.url).href.replace(/\/+$/, "")];
    } catch {
      return [];
    }
  });
}

function uploadKey(account: string, id: string): string {
  return `${account}|uploads|${id}`;
}

/**
 * The upload marks of attachments deleted here or on the server. The server deletes their files in
 * time, so an attachment that comes back (undo, a restored backup) must upload its file again.
 */
function deletedFiles(account: string, changes: Outgoing[], remote: Change): string[] {
  const here = changes.filter(({ entry, data }) => entry.kind === "attachments" && !data);
  const ids = [...here.map(({ entry }) => entry.record), ...(remote.attachments?.delete ?? [])];
  return ids.flatMap((id) => [blobKey(account, id), uploadKey(account, id)]);
}

function confirmedUploads(
  account: string,
  changes: Outgoing[],
  done: string[],
  output: RunOutput,
  previous: ReadonlyMap<string, number>
): SyncMeta[] {
  // Only a local write confirmed by this account can authorize a deferred file upload.
  const sent = new Set(done);
  const revisions = new Map(output.meta.map(({ id, seq }) => [id, seq]));
  const seen = new Map(output.remote.attachments?.put?.map((row) => [row.id, row]));
  const meta = [...output.meta];
  for (const { entry, data } of changes) {
    if (entry.kind !== "attachments" || !data || !sent.has(entry.id)) continue;
    const seq = revisions.get(entry.id);
    const remoteFile = seen.get(entry.record);
    if (seq && (!remoteFile || same(remoteFile, data))) {
      meta.push({ id: uploadKey(account, entry.record), seq });
    }
  }
  for (const attachment of output.unchangedAttachments ?? []) {
    const id = syncKey(account, "attachments", attachment);
    const upload = uploadKey(account, attachment);
    const seq = revisions.get(id);
    if (seq && !sent.has(id) && previous.has(upload) && previous.get(upload) === previous.get(id)) {
      meta.push({ id: upload, seq });
    }
  }
  return meta;
}

type ReviewedRecords = {
  snapshot: Snapshot;
  revision: number;
  hidden: Map<Kind, Set<string>>;
  hiddenRows: ReturnType<typeof reviewStored>["raw"];
};

type SavedRun = ReviewedRecords & {
  account: Account;
  secret?: string;
  checkpoint: number;
  pending: Map<string, OutboxEntry>;
  metadata: Map<string, number>;
  attachmentRecords: Map<string, Envelope>;
};

function calendarAccount(kind: AccountKind): boolean {
  return kind === "caldav" || kind === "etesync" || kind === "davx";
}

function repairsCalendarTitle(saved: SavedRun, row: Row): boolean {
  const prior = saved.hiddenRows.get("tasks")?.get(row.id);
  if (!prior || prior.projectId !== row.projectId) return false;
  const { title, updatedAt } = prior;
  if (typeof title !== "string" || typeof updatedAt !== "number") return false;
  if (typeof row.updatedAt !== "number" || row.updatedAt < updatedAt) return false;
  if (saved.pending.has(syncKey(saved.account.id, "tasks", row.id))) return false;
  const displayed = calendarTitle(title);
  return (
    title !== displayed &&
    readableRecord("tasks", { ...prior, title: displayed }) &&
    accountsFor([["tasks", prior]], saved.snapshot)[0] === saved.account.id
  );
}

const SETTLEMENT_ATTEMPTS = 5;

const HOME_RECORDS = new Set<Kind>(["labels", "filters", "views", "settings"]);

function homeReplayId(account: string): string {
  return `${account}|readHome`;
}

function localSettings(snapshot: Snapshot): Settings {
  return (
    snapshot.settings.find((row) => row.id === SETTINGS) ?? {
      id: SETTINGS,
      order: 0,
      defaults: {},
    }
  );
}

function homeSelection(
  before: Snapshot,
  after: Snapshot,
  entries: OutboxEntry[]
): SyncMeta | undefined {
  const home = localSettings(after).homeAccount;
  if (!home || home === localSettings(before).homeAccount) return;
  for (const entry of entries) {
    if (entry.account === home && HOME_RECORDS.has(entry.kind)) entry.initializeHome = true;
  }
  return { id: homeReplayId(home), seq: 1 };
}

function receivedHomeEntries(
  deferred: Outgoing[],
  incoming: Change,
  changed: (id: string) => boolean
): string[] {
  return deferred.flatMap(({ entry }) => {
    const rows = incoming[entry.kind];
    const received = rows?.put?.some(({ id }) => id === entry.record) ?? false;
    return !changed(entry.id) && (received || rows?.delete?.includes(entry.record))
      ? [entry.id]
      : [];
  });
}

function keepHomeRouting(rows: Rows<Row>, local: Settings, account: string): Rows<Row> {
  if (!rows.delete?.includes(SETTINGS) || local.homeAccount !== account) return rows;
  // A deleted server settings record resets shared preferences without unselecting Home.
  return {
    put: [...(rows.put ?? []), { id: SETTINGS, order: 0, defaults: {} }],
    delete: rows.delete.filter((id) => id !== SETTINGS),
  };
}

export class Sync {
  readonly links: Links;
  private state: SyncState;
  private readonly listeners = new Set<() => void>();
  private readonly secrets: Map<string, string>;
  private readonly outbox: Map<string, OutboxEntry>;
  private readonly meta: Map<string, number>;
  private readonly attachmentRecords = new Map<string, Envelope>();
  private readonly moves = new Map<string, ProjectMove>();
  private finishing?: { move: ProjectMove; done: Promise<void> };
  private remoteWrites = Promise.resolve();
  private reviewedRecords?: ReviewedRecords;
  private credentialsLocked?: string;
  /** The data key of each account this device can read, after unlock. */
  private readonly held = new Map<string, DataKey>();
  private readonly browser = new BrowserKeys();
  /** What this device remembers of each account's vault (rsauth ADR-029). */
  private readonly memories = new Map<string, Memory>();
  /** Accounts whose encryption the person is turning off right now. Never stored. */
  /** The last key vault header read per account (`docs/e2ee.md`, "Key Vault"). */
  private readonly headers = new Map<string, VaultHeader>();
  /**
   * Accounts whose password slot failed to open with a current export key (stale), with the salt
   * of that slot: a slot another device replaced has a new salt, so the mark no longer applies.
   */
  private readonly stale = new Map<string, string>();
  /** The run in flight per account. */
  private readonly runs = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly holdUntil = new Map<string, number>();
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private readonly cleanup: (() => void)[] = [];
  private readonly now: () => number;
  private readonly id: () => string;
  private readonly keys: KeyStore | undefined;

  constructor(
    private readonly workspace: Workspace,
    device: Device,
    private readonly store: Store,
    private readonly adapters: Partial<Record<AccountKind, Adapter>>,
    options: Options = {}
  ) {
    this.now = options.now ?? Date.now;
    this.id = options.id ?? newId;
    this.keys = options.keys;
    this.secrets = new Map(
      device.secrets
        .filter((entry) => !entry.id.startsWith("link:"))
        .map((secret) => [secret.id, secret.secret])
    );
    this.outbox = new Map(device.outbox.map((entry) => [entry.id, entry]));
    this.meta = new Map(
      device.meta.filter((row) => row.id !== DESKTOP_SNOOZES).map((row) => [row.id, row.seq])
    );
    for (const row of device.meta) {
      if (row.move) this.moves.set(row.id, row.move);
      if (row.attachmentRecord) this.attachmentRecords.set(row.id, row.attachmentRecord);
    }
    this.state = {
      accounts: byOrder(device.accounts),
      status: Object.fromEntries(
        device.accounts.map((account) => [account.id, { status: "syncing" } as AccountStatus])
      ),
    };
    this.links = new Links(this, workspace, device.secrets, this.now, () => this.set({}));
    workspace.track({
      complete: (id, now, all, matches) => this.links.complete(id, now, all, matches),
      record: (input) => this.record(input),
      download: (id) => this.download(id, { cache: false }),
      allowed: (before, change) => this.allowed(before, change),
      written: (written) => this.written(written),
    });
  }

  static async open(
    workspace: Workspace,
    store: Store,
    adapters: Partial<Record<AccountKind, Adapter>>,
    options: Options = {}
  ): Promise<Sync> {
    const { device, locked } = await deviceSnapshot(store);
    const sync = new Sync(workspace, device, store, adapters, options);
    if (locked) {
      sync.credentialsLocked = locked.message;
      for (const account of device.accounts) {
        if (account.kind !== "davx")
          sync.setStatus(account.id, {
            status: "locked",
            credentialsLocked: true,
            message: locked.message,
          });
      }
    } else await sync.loadKeys();
    if (options.schedule) sync.start();
    return sync;
  }

  getState = (): SyncState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  account(id: string): Account | undefined {
    return this.state.accounts.find((account) => account.id === id);
  }

  hasSecret(id: string): boolean {
    return this.secrets.has(id);
  }

  /** The account's token or password, for signing out on the server. */
  secret(id: string): string | undefined {
    return this.secrets.get(id);
  }

  taskSequence(account: string, task: string): number | undefined {
    return this.meta.get(syncKey(account, "tasks", task));
  }

  labelSequence(account: string, label: string): number | undefined {
    return this.meta.get(syncKey(account, "labels", label));
  }

  taskHasPendingChange(account: string, task: string): boolean {
    return this.outbox.has(syncKey(account, "tasks", task));
  }

  /** Outbox entries waiting for an account. */
  pending(account: string): number {
    let count = 0;
    for (const entry of this.outbox.values()) if (entry.account === account) count++;
    return count;
  }

  // Schedule

  /** Runs on load, every five minutes, on focus and when the browser is back online. */
  start(): void {
    const all = () => void this.runAll();
    const timer = setInterval(all, INTERVAL);
    this.cleanup.push(() => clearInterval(timer));
    if (typeof window !== "undefined") {
      window.addEventListener("focus", all);
      window.addEventListener("online", all);
      this.cleanup.push(() => {
        window.removeEventListener("focus", all);
        window.removeEventListener("online", all);
      });
    }
    all();
  }

  stop(): void {
    for (const step of this.cleanup.splice(0)) step();
    clearTimeout(this.debounce);
    this.browser.close();
    this.links.stop();
    this.workspace.track(undefined);
  }

  /** Runs every account ("Sync now"), each on its own. */
  async runAll(force = false): Promise<void> {
    await Promise.all(this.state.accounts.map(({ id }) => this.runAccount(id, force)));
  }

  async runAccount(id: string, force = false) {
    await this.run(id, force);
    if (this.state.status[id]?.status === "synced" && !this.holdUntil.has(id))
      await this.links.scheduled(id);
    else await this.links.local(id);
  }

  // Outbox

  private joinedLists(state: unknown): Set<string> {
    return new Set(
      Object.entries(readState(state).shares ?? {})
        .filter(([, share]) => isJoined(share.role))
        .map(([id]) => id)
    );
  }

  private recordAccounts(deletion: RecordChange["deletion"]): Account[] {
    if (!deletion) return this.state.accounts;
    const { account, accounts } = deletion;
    if (account && (!this.account(account) || !accounts.some(({ id }) => id === account))) {
      throw new Error("This item's sync account is unavailable. Reload Taskies before deleting.");
    }
    return accounts;
  }

  private record({
    before,
    after,
    change,
    move,
    pending,
    deletion,
  }: RecordChange): DeviceChange | undefined {
    const queued = pending ? new Map(pending.map((row) => [row.id, row])) : this.outbox;
    const available = this.recordAccounts(deletion);
    if (change.projects) this.checkDavxProjects(before.projects, after.projects, available);
    const [refused] = refusals(available, before, change);
    if (refused) throw new Error(refused.message);
    const accounts = new Map(
      available.map(
        ({ id, kind, state }) =>
          [id, kind === "taskies" ? this.joinedLists(state) : undefined] as const
      )
    );
    const entries = outboxEntries(
      before,
      after,
      change,
      accounts,
      NEW_OUTBOX_VERSION,
      this.now(),
      queued
    );
    if (!entries.length) return undefined;
    const calendarTasks = entries.filter(
      (entry) =>
        entry.kind === "tasks" &&
        available.find(({ id }) => id === entry.account)?.kind === "caldav"
    );
    if (calendarTasks.length) {
      const origin = new Map(before.tasks.map((task) => [task.id, task]));
      const updates = new Map(change.tasks?.put?.map((task) => [task.id, task]));
      for (const entry of calendarTasks) {
        const prior = queued.get(entry.id);
        const task = origin.get(entry.record);
        entry.sourceList = prior?.sourceList ?? task?.projectId;
        const edits = reminderEdits(prior?.reminderEdits, task, updates.get(entry.record));
        if (edits.length) entry.reminderEdits = edits;
      }
    }
    const meta: SyncMeta[] = [];
    const marker = move && pending && this.stage(move, { before, change, queued });
    if (marker) meta.push(marker);
    const home = change.settings && homeSelection(before, after, entries);
    if (home) meta.push(home);
    return { outbox: { put: entries }, ...(meta.length ? { meta: { put: meta } } : {}) };
  }

  /** The change without what the roles in shared lists refuse. */
  private allowed(before: Snapshot, change: Change): Change {
    return without(change, refusals(this.state.accounts, before, change));
  }

  private checkDavxProjects(
    before: Snapshot["projects"],
    after: Snapshot["projects"],
    accounts: Account[]
  ): void {
    const davx = new Set(accounts.filter((account) => account.kind === "davx").map(({ id }) => id));
    if (!davx.size) return;
    const current = new Map(
      before
        .filter((project) => davx.has(project.account ?? ""))
        .map((project) => [project.id, project])
    );
    const next = after.filter((project) => davx.has(project.account ?? ""));
    if (
      next.length !== current.size ||
      next.some((project) => {
        const previous = current.get(project.id);
        return (
          !previous ||
          project.account !== previous.account ||
          project.parentId !== previous.parentId
        );
      })
    )
      throw new Error(
        "Manage DAVx⁵ lists in Android. To unlink this project, remove its account in Settings."
      );
  }

  private stage(
    move: ProjectMove,
    {
      before,
      change,
      queued,
    }: { before: Snapshot; change: Change; queued: ReadonlyMap<string, OutboxEntry> }
  ): SyncMeta | undefined {
    const source = this.account(move.source);
    const destination = this.account(move.destination);
    if (!source || !destination) throw new Error("Choose a connected account.");
    const projects = new Set(
      move.rows.filter((row) => row.kind === "projects").map((row) => row.original)
    );
    if (
      before.projects.some(
        (project) => projects.has(project.id) && roleOf(this.state.accounts, project)
      )
    ) {
      throw new Error("Stop sharing the project and its sub-projects before moving them.");
    }
    if (!canVerify(source) || !canVerify(destination)) return undefined;
    if (this.moves.size)
      throw new Error("Finish the pending project move before starting another.");
    const targets = new Map(
      KINDS.flatMap((kind) =>
        (change[kind]?.put ?? []).map(
          (value) =>
            [syncKey(move.destination, kind, value.id), portable(kind, value as Row)] as const
        )
      )
    );
    for (const row of move.rows) {
      const key = syncKey(move.source, row.kind, row.original);
      row.base = this.meta.get(key);
      row.expected = targets.get(syncKey(move.destination, row.kind, row.copy));
      if (!row.base || queued.has(key) || !row.expected) {
        throw new Error("Sync this project before moving it to another account.");
      }
    }
    return { id: `${move.source}|moves|${this.id()}`, seq: 1, move };
  }

  private written(device: DeviceChange | undefined): void {
    for (const row of device?.meta?.put ?? []) if (row.move) this.moves.set(row.id, row.move);
    const entries = device?.outbox?.put ?? [];
    if (!entries.length) return;
    for (const entry of entries) this.outbox.set(entry.id, entry);
    this.schedulePending();
    this.emit();
  }

  private schedulePending(): void {
    if (!this.cleanup.length) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.runAll(), DEBOUNCE);
  }

  // Runs

  /**
   * Syncs one account. A run that starts while another runs for the same account is queued
   * once. `force` ignores a server's request to wait (a 429), for "Sync now".
   */
  async run(id: string, force = false): Promise<void> {
    for (let move = this.finishingFor(id); move; move = this.finishingFor(id)) await move;
    if (this.runs.has(id)) {
      this.again.add(id);
      return;
    }
    const account = this.account(id);
    const adapter = account && this.adapters[account.kind];
    if (!account || !adapter || (this.credentialsLocked && account.kind !== "davx")) return;
    if (!force && (this.holdUntil.get(id) ?? 0) > this.now()) return;
    if (account.kind !== "davx" && typeof navigator !== "undefined" && navigator.onLine === false) {
      this.setStatus(id, { status: "offline", message: "This device is offline." });
      return;
    }
    this.setStatus(id, { ...this.state.status[id], status: "syncing" });
    const current = this.once(account, adapter);
    this.runs.set(id, current);
    try {
      await current;
    } finally {
      this.runs.delete(id);
    }
    if (this.again.delete(id)) return this.run(id);
    await this.finishPendingMove(id);
  }

  /**
   * Waits until no run of the account is in flight, so a change to its `state` made next is not
   * overwritten by a run that started before it.
   */
  async idle(id: string): Promise<void> {
    for (let current = this.runs.get(id); current; current = this.runs.get(id)) await current;
  }

  private moveSide(id: string, snapshot: Snapshot) {
    const account = this.account(id);
    const adapter = account && this.adapters[account.kind];
    if (!account || !adapter || this.state.status[id]?.status !== "synced") return;
    return {
      adapter,
      input: {
        account,
        snapshot,
        changes: [],
        secret: this.secret(id),
        key: this.key(id),
        meta: this.meta,
        now: this.now(),
      },
    };
  }

  private finishingFor(id: string): Promise<void> | undefined {
    const active = this.finishing;
    if (active && (active.move.source === id || active.move.destination === id)) return active.done;
  }

  private async finishPendingMove(accountId: string): Promise<void> {
    for (const [id, move] of this.moves) {
      if (this.finishing) return;
      if (move.source !== accountId && move.destination !== accountId) continue;
      if (this.runs.has(move.source) || this.runs.has(move.destination)) continue;
      const done = this.completeMove(id, move).finally(() => {
        this.finishing = undefined;
      });
      this.finishing = { move, done };
      await done;
    }
  }

  private async completeMove(id: string, move: ProjectMove): Promise<void> {
    try {
      const before = this.workspace.getState();
      const source = this.moveSide(move.source, before);
      const destination = this.moveSide(move.destination, before);
      if (!source || !destination) return;
      if (
        move.rows.some(
          ({ kind, copy, original }) =>
            this.outbox.has(syncKey(move.destination, kind, copy)) ||
            this.outbox.has(syncKey(move.source, kind, original))
        )
      )
        return;
      const unchanged = () =>
        this.workspace.getState() === before &&
        [source.input, destination.input].every(
          ({ account, secret, key }) =>
            this.account(account.id) === account &&
            this.secret(account.id) === secret &&
            this.key(account.id) === key
        );
      const result = await finishMove(move, source, destination, unchanged);
      if (result === "retry") return;
      const committed = await this.commitRemote(async () => {
        if (!unchanged()) return false;
        await this.workspace.applyRemote(typeof result === "string" ? {} : result, {
          meta: { delete: [id] },
        });
        this.moves.delete(id);
        return true;
      });
      if (committed && result === "conflict") {
        this.setStatus(move.source, {
          status: "synced",
          message:
            "The original could not be removed safely. Both copies were kept. Review them before deleting either one.",
        });
      }
    } catch (error) {
      this.fail(move.source, error);
    }
  }

  /** Check ownership and apply records after earlier commits have succeeded or rolled back. */
  private commitRemote<T>(write: () => Promise<T>): Promise<T> {
    const done = this.remoteWrites.then(write);
    this.remoteWrites = done.then(
      () => {},
      () => {}
    );
    return done;
  }

  private async readRun(): Promise<SyncDeviceSnapshot & ReviewedRecords> {
    const cached = this.reviewedRecords;
    if (cached) {
      const current = await this.store.readSyncDevice();
      if (current.revision === cached.revision) return { ...current, ...cached };
    }
    const current = await this.store.readSync();
    const { hidden, raw } = reviewStored(current.snapshot);
    const records = {
      snapshot: current.snapshot,
      revision: current.revision,
      hidden,
      hiddenRows: raw,
    };
    this.reviewedRecords = records;
    return { ...current, ...records };
  }

  private advanceRecords(
    { snapshot, revision: previous, hidden, hiddenRows }: ReviewedRecords,
    revision: number
  ): void {
    if (this.reviewedRecords?.revision === previous) {
      this.reviewedRecords = { snapshot, revision, hidden, hiddenRows };
    }
  }

  private async persistedRun(id: string): Promise<SavedRun | undefined> {
    const { device, credentialsLocked, ...records } = await this.readRun();
    const account = device.accounts.find((row) => row.id === id);
    if (!account) return;
    if (credentialsLocked && account.kind !== "davx")
      throw new SyncError(credentialsLocked, "locked");
    const checkpoint = checkpointId(id);
    const meta = device.meta.filter(
      ({ id: key }) => key.startsWith(`${id}|`) && key !== checkpoint
    );
    return {
      account,
      secret: device.secrets.find((row) => row.id === id)?.secret,
      ...records,
      checkpoint: device.meta.find((row) => row.id === checkpoint)?.seq ?? 0,
      pending: new Map(
        device.outbox.filter((row) => row.account === id).map((row) => [row.id, row])
      ),
      metadata: new Map(meta.map((row) => [row.id, row.seq])),
      attachmentRecords: new Map(
        meta.flatMap((row) => (row.attachmentRecord ? [[row.id, row.attachmentRecord]] : []))
      ),
    };
  }

  private seeOutbox(saved: SavedRun, revision = saved.revision): void {
    for (const [id, row] of this.outbox) {
      if (row.account === saved.account.id && row.version <= revision && !saved.pending.has(id))
        this.outbox.delete(id);
    }
    for (const [id, row] of saved.pending) {
      if ((this.outbox.get(id)?.version ?? 0) <= revision) this.outbox.set(id, row);
    }
  }

  /** Re-read Home records before publishing local defaults, including after a restart. */
  private homeRead({ account, snapshot, metadata }: SavedRun, entries: OutboxEntry[]) {
    const id = homeReplayId(account.id);
    const replay = metadata.has(id) && localSettings(snapshot).homeAccount === account.id;
    const reread =
      replay && account.kind === "taskies"
        ? { ...account, state: { ...readState(account.state), cursor: 0 } }
        : account;
    const meta =
      replay && account.kind === "webdav"
        ? new Map(
            [...metadata].filter(
              ([key]) => ![...HOME_RECORDS].some((kind) => key.startsWith(`${account.id}|${kind}|`))
            )
          )
        : metadata;
    const changes = this.outgoing(account.id, entries, snapshot);
    const deferred = replay
      ? changes.filter(({ entry, data }) => data && HOME_RECORDS.has(entry.kind))
      : [];
    const held = new Set(deferred.map(({ entry }) => entry.id));
    return {
      id,
      replay,
      account: reread,
      meta,
      changes: changes.filter(({ entry }) => !held.has(entry.id)),
      deferred,
    };
  }

  private async beginRun(account: Account): Promise<SavedRun | undefined> {
    const token = this.secret(account.id);
    const saved = await this.persistedRun(account.id);
    if (!saved || saved.account.kind !== account.kind) return;
    if (account.kind !== "taskies") return saved;
    if (this.secret(account.id) !== token) return;
    if (saved.secret === token) return saved;
    this.endLocalSession(account, "Your session ended. Sign in again.");
  }

  private async once(account: Account, adapter: Adapter): Promise<void> {
    let secret: string | undefined;
    try {
      const captured = await this.beginRun(account);
      if (!captured) return;
      secret = captured.secret;
      if (secret === undefined) this.secrets.delete(account.id);
      else this.secrets.set(account.id, secret);
      this.seeOutbox(captured);
      const held = pendingGuard(captured.snapshot, captured.hidden);
      const entries = [...captured.pending.values()].filter(
        (entry) => !held(entry.kind, entry.record)
      );
      const versions = new Map(entries.map((entry) => [entry.id, entry.version]));
      const memory = adapter.vault ? await this.memory(captured.account) : undefined;
      const home = this.homeRead(captured, entries);
      const changes = home.changes;
      const before = this.workspace.getState();
      const output = await adapter.run(
        {
          account: home.account,
          secret,
          key: this.key(account.id),
          memory,
          changes,
          meta: home.meta,
          attachmentRecords: captured.attachmentRecords,
          snapshot: captured.snapshot,
          stillRestorable: (kind, row) =>
            !held(kind, row.id) &&
            !this.outbox.has(syncKey(account.id, kind, row.id)) &&
            (this.workspace.getState() === before ||
              same(
                this.workspace.getState()[kind].find(({ id }) => id === row.id),
                row
              )),
          restoreFileAvailable: async (attachment) => {
            const file = await this.workspace.blob(attachment.id);
            return (
              file !== undefined &&
              (await this.canUpload(account.id, attachment, file).catch(() => false))
            );
          },
          now: this.now(),
          progress: (progress) =>
            this.setStatus(account.id, {
              ...this.state.status[account.id],
              status: "syncing",
              progress,
            }),
        },
        (entry) => this.outbox.get(entry.id)?.version === entry.version
      );
      const saved = await this.commitRemote(() =>
        this.saveRun(captured, { home, output, versions })
      );
      if (!saved) return;
      const { next, skipped, invalidCalendarTasks } = saved;
      if (account.kind === "taskies") {
        this.links.confirm(account.id, !output.formChanged && !output.locked);
      }
      if (output.vault) this.remember(account.id, output.vault);
      if (output.memory) await this.recall(next, output.memory);
      if (output.key) await this.hold(next, output.key);
      this.replaceAccount(next);
      if (output.followUp) this.again.add(account.id);
      const warnings = [...output.warnings];
      if (skipped)
        warnings.push(
          "Some changes were ignored because they belong to another account or this device."
        );
      if (invalidCalendarTasks)
        warnings.push("Some calendar tasks could not be read. Existing copies were kept.");
      if (output.locked) {
        await this.drop(next);
        this.setStatus(account.id, { ...LOCKED, message: [LOCKED.message, ...warnings].join(" ") });
        return;
      }
      if (adapter.files) warnings.push(...(await this.uploads(next, adapter.files)));
      this.holdUntil.delete(account.id);
      this.setStatus(account.id, {
        status: "synced",
        syncedAt: this.now(),
        ...(output.sharing ? { sharing: output.sharing } : {}),
        message: warnings.length ? warnings.join(" ") : undefined,
      });
    } catch (error) {
      if (await this.expired(account, secret, error)) return;
      this.fail(account.id, error);
    }
  }

  private async saveRun(
    captured: SavedRun,
    input: {
      home: ReturnType<Sync["homeRead"]>;
      output: RunOutput;
      versions: ReadonlyMap<string, number>;
    }
  ): Promise<{ next: Account; skipped: boolean; invalidCalendarTasks: boolean } | undefined> {
    for (let attempt = 0; attempt < SETTLEMENT_ATTEMPTS; attempt++) {
      const saved = await this.persistedRun(captured.account.id);
      if (!saved) return;
      const { account } = saved;
      if (
        saved.secret !== captured.secret ||
        account.kind !== captured.account.kind ||
        account.url !== captured.account.url ||
        account.username !== captured.account.username
      ) {
        this.again.add(account.id);
        return;
      }
      if (
        saved.checkpoint !== captured.checkpoint ||
        !same(account.state, captured.account.state)
      ) {
        if (!(await this.keepAcceptedBase(saved, input.home.changes, input.output))) continue;
        this.replaceAccount(account);
        this.again.add(account.id);
        return;
      }
      const result = await this.storeRun(saved, input);
      if (result) return result;
    }
    throw new SyncError("Another tab is still saving changes. Try syncing again shortly.", "error");
  }

  private async keepAcceptedBase(
    saved: SavedRun,
    changes: Outgoing[],
    output: RunOutput
  ): Promise<boolean> {
    const accepted = output.accepted;
    if (!accepted?.size) return true;
    const meta = output.meta.filter(
      (row) => accepted.has(row.id) && row.seq > (saved.metadata.get(row.id) ?? 0)
    );
    if (!meta.length) return true;
    const put = this.afterAccepted(
      changes,
      {
        accepted: new Set(meta.map((row) => row.id)),
        pending: saved.pending,
      },
      this.joinedLists(output.state)
    );
    const revision = await this.workspace.applySync(
      {},
      { meta: { put: meta }, outbox: { put } },
      saved.revision
    );
    if (revision === null) return false;
    this.advanceRecords(saved, revision);
    for (const entry of put) saved.pending.set(entry.id, entry);
    this.seeOutbox(saved, revision);
    for (const row of meta) this.rememberMeta(row);
    return true;
  }

  private rememberMeta(row: SyncMeta): void {
    this.meta.set(row.id, row.seq);
    if (row.attachmentRecord) this.attachmentRecords.set(row.id, row.attachmentRecord);
    else this.attachmentRecords.delete(row.id);
  }

  private async storeRun(
    saved: SavedRun,
    {
      home,
      output,
      versions,
    }: {
      home: ReturnType<Sync["homeRead"]>;
      output: RunOutput;
      versions: ReadonlyMap<string, number>;
    }
  ) {
    const { account, pending } = saved;
    const { changes } = home;
    const changed = (id: string) => pending.get(id)?.version !== versions.get(id);
    const unchanged = changes.filter(({ entry }) => !changed(entry.id));
    const {
      change: incoming,
      skipped,
      invalidCalendarTasks,
    } = this.incoming(saved, {
      remote: output.remote,
      changed,
      outgoing: unchanged,
    });
    const joined = this.joinedLists(output.state);
    const { change: remote, entries: again } =
      account.kind === "taskies"
        ? this.repaired(saved, {
            changes: unchanged,
            remote: incoming,
            revived: output.revived ?? [],
            joined,
            changed,
          })
        : { change: incoming, entries: [] };
    if (output.accepted?.size) {
      again.push(...this.afterAccepted(changes, { accepted: output.accepted, pending }, joined));
    }
    const pushed = [
      ...output.done.filter((id) => versions.has(id) && !changed(id)),
      ...receivedHomeEntries(home.deferred, incoming, changed),
    ];
    const done = pushed.filter((id) => !again.some((entry) => entry.id === id));
    const next: Account = {
      ...account,
      state: output.state,
      updatedAt: Math.max(this.now(), account.updatedAt + 1),
    };
    const gone = deletedFiles(account.id, unchanged, incoming);
    const meta = confirmedUploads(account.id, changes, done, output, saved.metadata);
    const revisions = new Map(output.meta.map(({ id, seq }) => [id, seq]));
    for (const id of output.restoredAttachments ?? []) {
      const record = syncKey(account.id, "attachments", id);
      const seq = revisions.get(record);
      if (seq && !changed(record)) {
        gone.push(blobKey(account.id, id));
        meta.push({ id: uploadKey(account.id, id), seq });
      }
    }
    const global = output.remote;
    const replayed =
      home.replay &&
      !output.locked &&
      !output.incomplete &&
      !output.formChanged &&
      !output.warnings.length;
    if (
      canVerify(account) &&
      localSettings(saved.snapshot).homeAccount !== account.id &&
      (output.locked || global.labels || global.filters || global.views || global.settings)
    ) {
      meta.push({ id: home.id, seq: 1 });
    } else if (replayed) {
      gone.push(home.id);
    }
    const revision = await this.workspace.applySync(
      remote,
      {
        accounts: { put: [next] },
        outbox: { put: again, delete: done },
        meta: {
          put: [...meta, { id: checkpointId(account.id), seq: saved.checkpoint + 1 }],
          delete: gone,
        },
        ...(output.secret ? { secrets: { put: [{ id: account.id, secret: output.secret }] } } : {}),
      },
      saved.revision
    );
    if (revision === null) return;
    if (isEmpty(remote)) this.advanceRecords(saved, revision);
    if (output.secret) this.secrets.set(account.id, output.secret);
    for (const id of done) pending.delete(id);
    for (const entry of again) pending.set(entry.id, entry);
    this.seeOutbox(saved, revision);
    if (again.length || (replayed && home.deferred.some(({ entry }) => pending.has(entry.id)))) {
      this.again.add(account.id);
    }
    if (changes.some(({ entry }) => changed(entry.id))) this.schedulePending();
    for (const row of meta) this.rememberMeta(row);
    for (const id of gone) this.meta.delete(id);
    return { next, skipped, invalidCalendarTasks };
  }

  // Attachment files (#5)

  /** The attachments that belong to an account, by id. */
  private attachments(account: string): Map<string, Attachment> {
    const snapshot = this.workspace.snapshot();
    const owners = accountsFor(
      snapshot.attachments.map((row): [Kind, Row] => ["attachments", row as unknown as Row]),
      snapshot
    );
    return new Map(
      snapshot.attachments
        .filter((_, index) => owners[index] === account)
        .map((attachment) => [attachment.id, attachment])
    );
  }

  /**
   * Uploads the files of the account's attachments whose records the server has (no outbox
   * entry left) and whose bytes are on this device but not yet on the server. Returns warnings
   * for files the server refused (too large, quota); a sign-out or lost connection fails the run.
   */
  private async uploads(account: Account, files: Files): Promise<string[]> {
    const owned = this.attachments(account.id);
    if (!owned.size) return [];
    // Files wait while the device is locked, or writes everything back in plaintext.
    if (encrypted(account.state) && !this.writing(account)) return [];
    const key = this.writing(account);
    const local = new Set(await this.workspace.blobIds());
    const pending = [...owned.values()].filter(
      (attachment) =>
        local.has(attachment.id) &&
        !this.meta.has(blobKey(account.id, attachment.id)) &&
        this.meta.has(uploadKey(account.id, attachment.id)) &&
        this.meta.get(uploadKey(account.id, attachment.id)) ===
          this.meta.get(syncKey(account.id, "attachments", attachment.id)) &&
        !this.outbox.has(syncKey(account.id, "attachments", attachment.id))
    );
    const warnings: string[] = [];
    const uploaded: SyncMeta[] = [];
    try {
      for (const attachment of pending) {
        const file = await this.workspace.blob(attachment.id);
        if (!file) continue;
        try {
          if (!(await this.canUpload(account.id, attachment, file))) continue;
          const secret = this.secrets.get(account.id);
          const attachmentRecord = this.attachmentRecords.get(
            syncKey(account.id, "attachments", attachment.id)
          );
          if (await files.upload({ account, secret, key, attachment, file, attachmentRecord })) {
            uploaded.push({ id: blobKey(account.id, attachment.id), seq: 1 });
          }
        } catch (error) {
          if (error instanceof SyncError && error.status !== "error") throw error;
          warnings.push(`${attachment.name} was not uploaded: ${message(error)}`);
        }
      }
    } finally {
      await this.markUploaded(uploaded);
    }
    return warnings;
  }

  private async canUpload(account: string, attachment: Attachment, file: Blob): Promise<boolean> {
    if (file.size !== attachment.size || (await digest(file)) !== attachment.sha256.toLowerCase()) {
      throw new Error("The stored file does not match the attachment.");
    }
    return same(this.attachments(account).get(attachment.id), attachment);
  }

  private async markUploaded(rows: SyncMeta[]): Promise<void> {
    if (!rows.length) return;
    await this.workspace.applyRemote({}, { meta: { put: rows } });
    for (const row of rows) this.meta.set(row.id, row.seq);
  }

  /** True when an attachment belongs to an account whose backend stores files. */
  synced(id: string): boolean {
    for (const account of this.state.accounts) {
      if (this.adapters[account.kind]?.files && this.attachments(account.id).has(id)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Fetches the file of an attachment that is not on this device from its account's server and
   * optionally keeps them. Previews opt out to leave decrypted bytes in memory.
   */
  async download(id: string, { cache = true } = {}): Promise<Blob | undefined> {
    for (const account of this.state.accounts) {
      const files = this.adapters[account.kind]?.files;
      const attachment = files ? this.attachments(account.id).get(id) : undefined;
      if (!files || !attachment) continue;
      const key = this.key(account.id);
      if (encrypted(account.state) && !usableKey(account.state, key)) {
        throw new SyncError(LOCKED.message ?? "", "locked");
      }
      const secret = this.secrets.get(account.id);
      const attachmentRecord = this.attachmentRecords.get(syncKey(account.id, "attachments", id));
      const file = await files
        .download({ account, secret, key, attachment, attachmentRecord })
        .catch(async (error: unknown) => {
          await this.expired(account, secret, error);
          throw error;
        });
      if (account.kind === "webdav" && (await digest(file)) !== attachment.sha256.toLowerCase()) {
        throw new SyncError("The file does not match its attachment: it was changed.", "error");
      }
      if (cache) await this.cacheFile(account.id, attachment, file);
      return file;
    }
    return undefined;
  }

  private async cacheFile(account: string, attachment: Attachment, file: Blob): Promise<void> {
    if (await this.workspace.cacheAttachment(attachment, file)) {
      await this.markUploaded([{ id: blobKey(account, attachment.id), seq: 1 }]);
    }
  }

  private fail(id: string, error: unknown): void {
    if (error instanceof SyncError) {
      if (error.retryAfter) this.holdUntil.set(id, this.now() + error.retryAfter);
      log("warn", "web.sync.run.failed", { status: error.status, error: error.message });
      this.setStatus(id, {
        ...this.state.status[id],
        status: error.status,
        message: error.message,
        help: error.help,
        progress: undefined,
        unproven: error instanceof UnprovenError,
        startedOver: error instanceof UnprovenError && error.startedOver,
        databaseRestored: error instanceof UnprovenError && error.databaseRestored,
        encryptionSetup: error instanceof EncryptionSetupRequired,
      });
      return;
    }
    log("error", "web.sync.run.failed", { error: message(error) });
    this.setStatus(id, {
      ...this.state.status[id],
      status: "error",
      message: `Sync failed: ${message(error)}`,
      progress: undefined,
    });
  }

  /** An edit made during an accepted move starts in the acknowledged destination.
   * Never rebind a queued change to a conflicting remote copy. */
  private afterAccepted(
    changes: Outgoing[],
    {
      accepted,
      pending,
    }: { accepted: ReadonlySet<string>; pending: ReadonlyMap<string, OutboxEntry> },
    joined: ReadonlySet<string>
  ): OutboxEntry[] {
    const next: OutboxEntry[] = [];
    for (const { entry, data } of changes) {
      const later = pending.get(entry.id);
      if (!later || entry.version === later.version || !accepted.has(entry.id)) continue;
      const sourceList = sharedOrigin(joined, entry.kind, data);
      if (sourceList !== later.sourceList) next.push({ ...later, sourceList });
    }
    return next;
  }

  /** The records of the outbox entries as they are now, `null` where gone from the account. */
  private outgoing(account: string, entries: OutboxEntry[], snapshot: Snapshot): Outgoing[] {
    if (!entries.length) return [];
    const tables = new Map<Kind, Map<string, Row>>();
    const find = (kind: Kind, id: string) => {
      let table = tables.get(kind);
      if (!table) {
        table = new Map((snapshot[kind] as Row[]).map((row) => [row.id, row]));
        tables.set(kind, table);
      }
      return table.get(id);
    };
    const rows = entries.map((entry): [Kind, Row | undefined] => [
      entry.kind,
      find(entry.kind, entry.record),
    ]);
    const accounts = accountsFor(rows, snapshot);
    return entries.map((entry, index) => {
      const row = rows[index]?.[1];
      const data = row && accounts[index] === account ? portable(entry.kind, row) : null;
      return { entry, data };
    });
  }

  /** Filters by local ownership before using changes to establish the owner of new children. */
  private incoming(
    saved: SavedRun,
    {
      remote,
      changed,
      outgoing,
    }: { remote: Change; changed: (id: string) => boolean; outgoing: Outgoing[] }
  ) {
    const { account, snapshot, hidden } = saved;
    const change: Change = {};
    let skipped = false;
    let invalidCalendarTasks = false;
    if (isEmpty(remote)) return { change, skipped, invalidCalendarTasks };
    const local = localSettings(snapshot);
    // A winning task edit may refer to a project this device just deleted. Only this
    // account's own captured deletions may establish that ownership for revive().
    const present = new Set(snapshot.projects.map((row) => row.id));
    const deleted = outgoing.flatMap(({ entry, data }) =>
      entry.kind === "projects" &&
      entry.was &&
      data === null &&
      entry.account === account.id &&
      !present.has(entry.record)
        ? [entry.was as Project]
        : []
    );
    let candidate = deleted.length ? apply(snapshot, { projects: { put: deleted } }) : snapshot;
    for (const kind of KINDS) {
      const read = remote[kind] as Rows<Row> | undefined;
      if (!read) continue;
      const rows = kind === "settings" ? keepHomeRouting(read, local, account.id) : read;
      const incomingIds = new Set([
        ...(rows.put ?? []).map(({ id }) => id),
        ...(rows.delete ?? []),
      ]);
      const existing = (snapshot[kind] as Row[]).filter(({ id }) => incomingIds.has(id));
      const owners = accountsFor(
        existing.map((row) => [kind, row]),
        snapshot
      );
      const collisions = new Set(
        existing.filter((_, index) => owners[index] !== account.id).map(({ id }) => id)
      );
      if (collisions.size) skipped = true;
      const keep = (id: string) => !collisions.has(id) && !changed(syncKey(account.id, kind, id));
      const calendarTasks = kind === "tasks" && calendarAccount(account.kind);
      const proposed = (rows.put ?? [])
        .filter((row) => {
          if (!keep(row.id) || isRemoteInbox(kind, row.id, row)) return false;
          if (calendarTasks && !readableRecord(kind, row)) {
            invalidCalendarTasks = true;
            return false;
          }
          if (!hidden.get(kind)?.has(row.id)) return true;
          return calendarTasks && repairsCalendarTitle(saved, row);
        })
        .map((row) => adopt(kind, row, account.id, local));
      // Projects arrive before their descendants. For a project batch, resolve its own nesting.
      const parents =
        kind === "projects"
          ? apply(candidate, { projects: { put: proposed as Snapshot["projects"] } })
          : candidate;
      const destination = accountsFor(
        proposed.map((row) => [kind, row]),
        parents
      );
      const localCalendarLabels =
        kind === "labels" && (account.kind === "caldav" || account.kind === "etesync");
      const put = proposed.filter(
        (_, index) => localCalendarLabels || destination[index] === account.id
      );
      if (put.length !== proposed.length) skipped = true;
      const remove = (rows.delete ?? []).filter(
        (id) => keep(id) && !hidden.get(kind)?.has(id) && !isRemoteInbox(kind, id)
      );
      if (put.length || remove.length) {
        (change[kind] as Rows<Row>) = { put, delete: remove };
      }
      // Ownership checks use the accepted parent rows and retain deleted parents until all
      // their child changes have been checked.
      if ((kind === "projects" || kind === "tasks") && put.length) {
        candidate = apply(candidate, { [kind]: { put } } as Change);
      }
    }
    return { change, skipped, invalidCalendarTasks };
  }

  /**
   * What a run brought in, with what an edit that won over a deletion needs around it
   * (`docs/sync.md`, "Edits That Win Over a Deletion"; the domain's `revive` decides), and the
   * outbox entries that send it to the server again. `revived` are tasks this device edited; a
   * task it deleted comes back in `remote`.
   */
  private repaired(
    saved: SavedRun,
    {
      changes,
      remote,
      revived,
      joined,
      changed,
    }: {
      changes: Outgoing[];
      remote: Change;
      revived: string[];
      joined: ReadonlySet<string>;
      changed: (id: string) => boolean;
    }
  ): { change: Change; entries: OutboxEntry[] } {
    if (!changes.length && !revived.length && isEmpty(remote))
      return { change: remote, entries: [] };
    const account = saved.account.id;
    const before = saved.snapshot;
    const after = apply(before, remote);
    const own = changes.filter(({ entry, data }) => entry.was && data === null);
    const ownTasks = new Map(
      own.flatMap(({ entry }) => (entry.kind === "tasks" ? [[entry.record, entry.version]] : []))
    );
    const lost = <K extends Kind>(kind: K): Snapshot[K] => {
      const removed = new Set(remote[kind]?.delete);
      const kept = new Set((after[kind] as Row[]).map((row) => row.id));
      return [
        ...(before[kind] as Row[]).filter((row) => removed.has(row.id)),
        ...own.flatMap(({ entry }) => {
          if (entry.kind !== kind || !entry.was || kept.has(entry.record)) return [];
          // Of a task's own records, only those deleted together with it.
          const { taskId } = entry.was as { id: string; taskId?: string };
          return !taskId || ownTasks.get(taskId) === entry.version ? [entry.was] : [];
        }),
      ] as Snapshot[K];
    };
    const gone = lost("tasks");
    const projects = lost("projects");
    const sections = lost("sections");
    const back = new Set((remote.tasks?.put ?? []).map((task) => task.id));
    const returned = [...revived, ...[...ownTasks.keys()].filter((id) => back.has(id))].filter(
      (id) => !changed(syncKey(account, "tasks", id))
    );
    if (!gone.length && !projects.length && !sections.length && !returned.length) {
      return { change: remote, entries: [] };
    }
    const now = this.now();
    const input = {
      tasks: after.tasks,
      projects: after.projects,
      returned,
      lost: {
        projects,
        sections,
        tasks: gone,
        timeEntries: lost("timeEntries"),
        attachments: lost("attachments"),
      },
    };
    const change: Change = { ...remote };
    const entries: OutboxEntry[] = [];
    const version = NEW_OUTBOX_VERSION;
    for (const [kind, repairs] of Object.entries(revive(input, now)) as [Kind, Row[]][]) {
      const rows = repairs.filter((row) => !changed(syncKey(account, kind, row.id)));
      if (!rows.length) continue;
      const ids = new Set(rows.map((row) => row.id));
      const { put = [], delete: remove = [] } = (remote[kind] ?? {}) as Rows<Row>;
      (change[kind] as Rows<Row>) = {
        put: [...put.filter((row) => !ids.has(row.id)), ...rows],
        delete: remove.filter((id) => !ids.has(id)),
      };
      for (const row of rows) {
        const record = row.id;
        const id = syncKey(account, kind, record);
        const sourceList = sharedOrigin(joined, kind, row);
        entries.push({ id, account, kind, record, version, at: now, sourceList });
      }
    }
    return { change, entries };
  }

  // Accounts

  /**
   * Connects an account. `secret` is the session token or password; `state` the adapter's
   * starting state (the CalDAV calendars picked). Returns the stored account.
   */
  async addAccount(
    input: NewAccount,
    secret: string | undefined,
    state: unknown = null,
    projects: Change = {}
  ): Promise<Account> {
    return this.storeAccount(this.prepareAccount(input, state), secret, projects);
  }

  /** Connects a Taskies account with the user verified by its server. */
  async connectTaskies(
    input: Omit<NewAccount, "kind">,
    token: string,
    signIn?: VaultSignIn
  ): Promise<Account> {
    const account = this.prepareAccount({ ...input, kind: "taskies" }, null);
    const vaultName = vaultAccountName(account.name, signIn);
    const identity = { ...(await accountIdentity(account.url, token)), vaultName };
    return this.storeAccount(account, token, {}, identity);
  }

  private prepareAccount(input: NewAccount, state: unknown): Account {
    if (this.credentialsLocked && input.kind !== "davx") throw new Error(this.credentialsLocked);
    const blocked = this.plainBlocked(input.kind);
    if (blocked) throw new Error(blocked);
    if (
      input.kind === "webdav" &&
      this.state.accounts.some(
        (account) => account.kind === "webdav" && sameWebdavDataset(account.state, state)
      )
    )
      throw new Error("This WebDAV folder is already connected.");
    const order = this.state.accounts.reduce((max, other) => Math.max(max, other.order + 1), 0);
    return { ...createAccount({ ...input, order }, this.id(), this.now()), state };
  }

  private async storeAccount(
    account: Account,
    secret: string | undefined,
    projects: Change,
    identity?: Identity
  ): Promise<Account> {
    const put: Secret[] = secret ? [{ id: account.id, secret }] : [];
    if (identity) put.push({ id: identityKey(account.id), secret: JSON.stringify(identity) });
    const bound = this.bind(projects, account.id);
    const change = { accounts: { put: [account] }, secrets: { put } };
    if (identity || account.kind === "caldav") {
      await this.storeConnection(account, bound, change, identity);
    } else {
      await this.workspace.applyRemote(bound, change);
    }
    for (const entry of put) this.secrets.set(entry.id, entry.secret);
    this.replaceAccount(account);
    if (identity) await this.openBrowser(account);
    this.setStatus(account.id, { status: "syncing" });
    await this.run(account.id, true);
    return account;
  }

  private async storeConnection(
    account: Account,
    projects: Change,
    change: DeviceChange,
    identity?: Identity
  ): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { device, revision } = await this.store.readSync();
      if (identity) {
        this.checkIdentity(device, identity);
      } else {
        const picked = calendarUrls(account);
        if (
          device.accounts.some(
            (stored) =>
              stored.kind === "caldav" &&
              stored.username === account.username &&
              calendarUrls(stored).some((url) => picked.includes(url))
          )
        ) {
          throw new Error("One or more selected calendars are already connected.");
        }
      }
      if ((await this.workspace.applySync(projects, change, revision)) !== null) return;
    }
    throw new Error("Another tab is saving account changes. Try again.");
  }

  private checkIdentity(device: Device, identity: Identity): void {
    const identities = new Map(device.secrets.map(({ id, secret }) => [id, secret]));
    const duplicate = device.accounts.find(({ id }) => {
      const saved = readIdentity(identities.get(identityKey(id)));
      return saved?.server === identity.server && saved.vaultName === identity.vaultName;
    });
    if (duplicate) {
      throw new Error(
        `“${duplicate.name}” already uses this sign-in name or account label. Sign in from its settings or choose a different label for a new account.`
      );
    }
  }

  /** Projects made for a new account (CalDAV calendars) join it. */
  private bind(change: Change, account: string): Change {
    const projects = change.projects?.put?.map((project) => ({ ...project, account }));
    return projects ? { ...change, projects: { ...change.projects, put: projects } } : change;
  }

  /** The name verified by Taskies for this account, even while signed out. */
  identityName(id: string): string | undefined {
    return readIdentity(this.secrets.get(identityKey(id)))?.name;
  }

  /** Signs out while keeping the stored identity. */
  async signOutAccount(id: string): Promise<void> {
    const account = this.account(id);
    const token = this.secret(id);
    if (account?.kind === "taskies" && token) {
      await signOut(account.url, token);
    }
    await this.setSecret(id, undefined);
  }

  /** Stores a new token or password (`undefined` signs out) and syncs. */
  async setSecret(id: string, secret: string | undefined, server?: string): Promise<void> {
    if (this.credentialsLocked) throw new Error(this.credentialsLocked);
    const account = this.account(id);
    if (!account || (server !== undefined && account.kind !== "taskies")) {
      throw new Error("The requested sync account is no longer available.");
    }
    const put: Secret[] = secret ? [{ id, secret }] : [];
    if (secret && account.kind === "taskies") {
      const identity = await this.verifyIdentity(account, secret, server);
      put.push({ id: identityKey(id), secret: JSON.stringify(identity) });
    }
    await this.store.write({}, { secrets: secret ? { put } : { delete: [id] } });
    for (const entry of put) this.secrets.set(entry.id, entry.secret);
    if (!secret) this.secrets.delete(id);
    this.links.confirm(id, false);
    if (secret) {
      if (account.kind === "taskies") await this.openBrowser(account);
      this.holdUntil.delete(id);
      await this.run(id, true);
    } else {
      const cleared = await this.endSession(account);
      this.setStatus(id, {
        status: "signedOut",
        message: cleared
          ? "Signed out."
          : "Signed out. This browser may still hold the account key.",
      });
    }
  }

  private async verifyIdentity(
    account: Account,
    token: string,
    server?: string
  ): Promise<Identity> {
    const { id, url, name } = account;
    const previous = this.secret(id);
    const before = await this.savedSignIn(account, previous);
    const known = readIdentity(before.binding);
    if (known?.server !== baseUrl(url)) throw new OriginalAccountRequired(name);
    if (server !== undefined && baseUrl(server) !== known.server) {
      throw new OriginalAccountRequired(name, known.name);
    }
    const linked = this.links.hasVerifiedLink(id, known, before.secrets);
    const proposed = await accountIdentity(url, token);
    if (proposed.subject !== known.subject) throw new OriginalAccountRequired(name, known.name);

    await this.idle(id);
    const after = await this.savedSignIn(account, previous);
    if (
      after.binding !== before.binding ||
      this.links.hasVerifiedLink(id, known, after.secrets) !== linked
    ) {
      throw signInChanged();
    }
    return { ...proposed, vaultName: known.vaultName };
  }

  private async savedSignIn(account: Account, token: string | undefined) {
    const { id, url } = account;
    const { accounts, secrets } = await this.store.loadDevice();
    const saved = accounts.find((entry) => entry.id === id);
    if (
      saved?.kind !== "taskies" ||
      saved.url !== url ||
      this.account(id)?.url !== url ||
      this.secret(id) !== token ||
      secrets.find((entry) => entry.id === id)?.secret !== token
    )
      throw signInChanged();

    return {
      binding: secrets.find((entry) => entry.id === identityKey(id))?.secret,
      secrets,
    };
  }

  async renameAccount(id: string, name: string): Promise<void> {
    const account = this.account(id);
    if (!account || !name.trim()) return;
    const next = { ...account, name: name.trim(), updatedAt: this.now() };
    await this.workspace.applyRemote({}, { accounts: { put: [next] } });
    this.replaceAccount(next);
  }

  /**
   * Syncs more task calendars of a CalDAV account (`docs/sync.md`, "CalDAV"): each becomes a new
   * project of the account. Calendars it already syncs are skipped.
   */
  async addCalendars(id: string, calendars: Collection[]): Promise<void> {
    const blocked = this.plainBlocked("caldav");
    if (blocked) throw new Error(blocked);
    await loadCaldav();
    await this.idle(id);
    const account = this.account(id);
    if (account?.kind !== "caldav") return;
    const fresh = unsynced(calendars, account.state);
    if (!fresh.length) return;
    const picked = calendarProjects(fresh, this.workspace.snapshot().projects, this.now(), this.id);
    const state = readCalendars(account.state);
    const added = startCalendars(
      picked.map(({ calendar, project }) => ({ calendar, projectId: project.id }))
    );
    const next: Account = {
      ...account,
      state: { ...state, calendars: [...state.calendars, ...added] },
      updatedAt: this.now(),
    };
    this.replaceAccount(next);
    const projects = this.bind({ projects: { put: picked.map(({ project }) => project) } }, id);
    await this.workspace.applyRemote(projects, { accounts: { put: [next] } });
    await this.run(id, true);
  }

  /**
   * Stops syncing the calendar of a top-level project of a CalDAV account. The project and its
   * sub-projects stay on the device as local ones, with their tasks; the calendars and their
   * tasks stay on the server as they are.
   */
  async removeCalendar(id: string, projectId: string): Promise<void> {
    await this.idle(id);
    for (let attempt = 0; attempt < SETTLEMENT_ATTEMPTS; attempt++) {
      const saved = await this.persistedRun(id);
      if (saved?.account.kind !== "caldav") return;
      if (await this.detachCalendar(saved, projectId)) return;
    }
    throw new SyncError(
      "Another tab is still saving changes. Try removing the list again shortly.",
      "error"
    );
  }

  private async detachCalendar(saved: SavedRun, projectId: string): Promise<boolean> {
    const { snapshot, account } = saved;
    const moved = moveToAccount(snapshot.projects, projectId, null, this.now());
    const projects = new Set([projectId, ...moved.map((project) => project.id)]);
    const tasks = new Set(
      snapshot.tasks.filter((task) => projects.has(task.projectId)).map((task) => task.id)
    );
    const owned = new Set([
      ...[...projects].map((record) => `projects|${record}`),
      ...snapshot.sections
        .filter((section) => projects.has(section.projectId))
        .map((section) => `sections|${section.id}`),
      ...[...tasks].map((record) => `tasks|${record}`),
      ...snapshot.timeEntries
        .filter((entry) => tasks.has(entry.taskId))
        .map((entry) => `timeEntries|${entry.id}`),
      ...snapshot.attachments
        .filter((attachment) => tasks.has(attachment.taskId))
        .map((attachment) => `attachments|${attachment.id}`),
    ]);
    // Without their outbox entries the next run neither uploads nor deletes these records.
    const outbox = [...saved.pending.values()].filter((entry) =>
      owned.has(`${entry.kind}|${entry.record}`)
    );
    const state = readCalendars(account.state);
    const next: Account = {
      ...account,
      state: {
        ...state,
        calendars: state.calendars.filter((calendar) => !projects.has(calendar.projectId)),
      },
      updatedAt: Math.max(this.now(), account.updatedAt + 1),
    };
    const revision = await this.workspace.applySync(
      { projects: { put: moved } },
      { accounts: { put: [next] }, outbox: { delete: outbox.map((entry) => entry.id) } },
      saved.revision
    );
    if (revision === null) return false;
    for (const entry of outbox) saved.pending.delete(entry.id);
    this.seeOutbox(saved, revision);
    this.replaceAccount(next);
    return true;
  }

  /**
   * The accounts a project may go to: Taskies and EteSync accounts, and CalDAV accounts unless a
   * Taskies account encrypts (`docs/e2ee.md`, "Switching Rules": E2EE and CalDAV are either-or).
   */
  projectAccounts(): Account[] {
    const blocked = this.encrypting() !== undefined;
    return this.state.accounts.filter(
      (account) =>
        account.kind === "taskies" ||
        account.kind === "etesync" ||
        ((account.kind === "caldav" || account.kind === "webdav") && !blocked)
    );
  }

  /**
   * The accounts labels, saved filters, view options and settings may follow (the home account):
   * Taskies accounts. CalDAV and EteSync have no place for them.
   */
  homeAccounts(): Account[] {
    return this.state.accounts.filter(
      (account) =>
        account.kind === "taskies" ||
        (account.kind === "webdav" && !this.plainBlocked(account.kind))
    );
  }

  private accountMeta(id: string): string[] {
    const prefix = `${id}|`;
    const meta = [...this.meta.keys()].filter((key) => key.startsWith(prefix));
    for (const [key, move] of this.moves) {
      if (move.destination === id || move.source === id) meta.push(key);
    }
    return meta;
  }

  private async disconnectAccount(account: Account | undefined): Promise<void> {
    if (!account) return;
    if (account.kind === "taskies") {
      await this.links.disconnect(account.id, true);
      await this.links.leaveMilestones(account.id);
    }
    // DAVx⁵ owns the sign-in. Only release the adapter's local state.
    if (account.kind === "davx") this.release(account);
    else await this.endSession(account);
  }

  /** Disconnects the account here. Deleting its local projects requires reviewing any unsent work. */
  async removeAccount(id: string, keep: boolean, reviewed?: UnsentAccountChanges): Promise<void> {
    for (let move = this.finishingFor(id); move; move = this.finishingFor(id)) await move;
    const removed = this.account(id);
    const davx = removed?.kind === "davx";
    if (this.credentialsLocked && !davx) throw new Error(this.credentialsLocked);
    if (!keep && !reviewed) {
      await this.idle(id);
      await this.run(id, true);
    }
    // A kept project needs its local link references removed while it still belongs to the account.
    if (keep) await this.disconnectAccount(removed);
    await this.detachAccount(id, { keep, davx, reviewed });
    if (!keep) {
      this.secrets.delete(id);
      await this.disconnectAccount(removed).catch(async (error: unknown) => {
        if (removed && !davx) await this.endSession(removed);
        log("warn", "web.sync.account.cleanup-failed", { error: message(error) });
      });
    }
    for (const [key, entry] of this.outbox) if (entry.account === id) this.outbox.delete(key);
    for (const key of this.accountMeta(id)) {
      this.meta.delete(key);
      this.attachmentRecords.delete(key);
      this.moves.delete(key);
    }
    this.secrets.delete(id);
    this.secrets.delete(identityKey(id));
    try {
      forgetAssistant(id);
    } catch (error) {
      // Storage can be disabled. Finish removing the account from memory as well.
      log("warn", "web.assistant.history.remove-failed", { error: message(error) });
    }
    this.headers.delete(id);
    this.stale.delete(id);
    const { [id]: _, ...status } = this.state.status;
    this.set({ accounts: this.state.accounts.filter((account) => account.id !== id), status });
  }

  private async detachAccount(id: string, options: RemovalOptions): Promise<void> {
    for (let attempt = 0; attempt < SETTLEMENT_ATTEMPTS; attempt++) {
      const saved = await this.store.readSync();
      if (!saved.device.accounts.some((row) => row.id === id)) return;
      if (saved.credentialsLocked && !options.davx) throw new Error(saved.credentialsLocked);
      if (await this.removeSavedAccount(id, options, saved)) return;
    }
    throw new SyncError(
      "Another tab is still saving changes. Try removing the account again shortly.",
      "error"
    );
  }

  private async removeSavedAccount(
    id: string,
    { keep, davx, reviewed }: RemovalOptions,
    { snapshot, device, revision }: Awaited<ReturnType<Store["readSync"]>>
  ): Promise<boolean> {
    reviewStored(snapshot);
    const owned = this.workspace.accountRecords(id, snapshot);
    const queued = device.outbox.filter((entry) => entry.account === id);
    if (!keep) {
      await this.requireReviewedRemoval(id, queued, owned, snapshot, device.meta, reviewed);
    }
    const projects = new Set(owned.projects?.delete ?? []);
    const change: Change = keep
      ? {
          projects: {
            put: snapshot.projects
              .filter((project) => projects.has(project.id))
              .map((project) => {
                const { account: _, ...rest } = project;
                return rest;
              }),
          },
        }
      : owned;
    const settings = localSettings(snapshot);
    if (settings.homeAccount === id || settings.defaultAccount === id) {
      const next: Settings = { ...settings };
      if (next.homeAccount === id) delete next.homeAccount;
      if (next.defaultAccount === id) delete next.defaultAccount;
      change.settings = { put: [next] };
    }
    const outbox = queued.map(({ id }) => id);
    const meta = device.meta
      .filter(({ id: key, move }) => key.startsWith(`${id}|`) || move?.destination === id)
      .map(({ id }) => id);
    const stored = await this.workspace.applySync(
      change,
      {
        accounts: { delete: [id] },
        ...(!davx && { secrets: { delete: [id, identityKey(id)] } }),
        outbox: { delete: outbox },
        meta: { delete: meta },
      },
      revision
    );
    return stored !== null;
  }

  private async requireReviewedRemoval(
    account: string,
    queued: OutboxEntry[],
    owned: Change,
    snapshot: Snapshot,
    meta: SyncMeta[],
    reviewed?: UnsentAccountChanges
  ): Promise<void> {
    const changes = new Map<string, number | string>(
      queued.map(({ id, version }) => [id, version])
    );
    const attachments = owned.attachments?.delete ?? [];
    if (attachments.length) {
      // The record may have synced even though its file is still only on this device.
      const local = new Set(await this.store.blobIds());
      const confirmed = new Set(meta.map(({ id }) => id));
      const ids = new Set(attachments);
      for (const { id, sha256 } of snapshot.attachments) {
        if (!ids.has(id) || !local.has(id) || changes.has(syncKey(account, "attachments", id)))
          continue;
        const key = blobKey(account, id);
        if (!confirmed.has(key)) changes.set(key, sha256);
      }
    }
    if (changes.size && !reviewed?.includes(account, changes)) {
      throw new UnsentAccountChanges(account, changes);
    }
  }

  // End-to-end encryption (`docs/e2ee.md`)

  /** The data key of an account, while this device holds it. */
  private key(id: string): DataKey | undefined {
    return this.held.get(id);
  }

  /** Reads only keys belonging to a signed-in account. */
  private async loadKeys(): Promise<void> {
    // Never import a plaintext key left by a previous build.
    const obsolete = [...this.secrets.keys()].filter((id) => id.startsWith("e2ee:"));
    if (obsolete.length) {
      for (const id of obsolete) this.secrets.delete(id);
      await this.store.write({}, { secrets: { delete: obsolete } });
    }
    const accounts = this.state.accounts.filter((account) => account.kind === "taskies");
    if (!this.keys) await this.clearSignedOut(accounts);
    for (const account of accounts) {
      if (!this.hasSecret(account.id)) continue;
      if (!this.keys) {
        await this.openBrowser(account);
        continue;
      }
      try {
        const stored = await this.keys.load(account);
        if (!stored) continue;
        const { kid, key } = JSON.parse(stored) as DataKey;
        this.held.set(account.id, { kid, key });
      } catch (error) {
        log("warn", "web.e2ee.key.load-failed", { error: message(error) });
      }
    }
  }

  private browserIdentity(account: Account): Identity | undefined {
    const identity = readIdentity(this.secrets.get(identityKey(account.id)));
    if (identity?.server === baseUrl(account.url)) return identity;
  }

  /** On startup, clear the key for each account whose session ended. */
  private async clearSignedOut(accounts: Account[]): Promise<void> {
    const identities = accounts.flatMap((account) => {
      const identity = this.browserIdentity(account);
      if (!identity) return [];
      const place = JSON.stringify([identity.server.toLowerCase(), identity.subject]);
      return [{ account, identity, place }];
    });
    const active = new Set(
      identities.filter(({ account }) => this.hasSecret(account.id)).map(({ place }) => place)
    );
    for (const { account, identity, place } of identities) {
      if (active.has(place)) continue;
      await forgetKept(identity.server, identity.subject).catch(() =>
        this.setStatus(account.id, {
          status: "signedOut",
          message: "This browser may still hold the account key.",
        })
      );
    }
  }

  private async openBrowser(account: Account): Promise<void> {
    if (this.keys) return;
    const { id } = account;
    const identity = this.browserIdentity(account);
    if (!identity) return;
    const key = await this.browser.open(id, account.url, identity.subject, () => {
      this.release(account);
      // The persisted session may already belong to a newer sign-in in another tab.
      this.secrets.delete(id);
      this.setStatus(id, { status: "signedOut", message: "Your session ended. Sign in again." });
    });
    if (key && this.hasSecret(id)) this.held.set(id, key);
  }

  /** A locked secret store or unavailable browser storage leaves the key in memory only. */
  private async hold(account: Account, key: DataKey): Promise<void> {
    if (!this.hasSecret(account.id)) return;
    this.held.set(account.id, key);
    if (!this.keys) return this.browser.save(account.id, key);
    try {
      await this.keys.save(account, JSON.stringify(key));
    } catch (error) {
      log("warn", "web.e2ee.key.save-failed", { error: message(error) });
    }
  }

  private release(account: Account): boolean {
    this.adapters[account.kind]?.forget?.(account.id);
    return this.held.delete(account.id);
  }

  /** The person remains signed in, but this key is no longer current. */
  private async drop(account: Account): Promise<void> {
    const held = this.release(account);
    if (!this.keys) return this.browser.drop(account.id);
    if (!held) return;
    await this.keys.remove(account).catch((error: unknown) => {
      log("warn", "web.e2ee.key.remove-failed", { error: message(error) });
    });
  }

  private async endSession(account: Account): Promise<boolean> {
    if (this.keys) await this.drop(account);
    else {
      this.release(account);
      try {
        await this.browser.end(account.id);
      } catch {
        log("warn", "web.e2ee.key.remove-failed", {});
        return false;
      }
    }
    return true;
  }

  private endLocalSession(account: Account, message: string): void {
    this.release(account);
    this.secrets.delete(account.id);
    this.setStatus(account.id, { status: "signedOut", message });
  }

  private async expired(
    account: Account,
    token: string | undefined,
    error: unknown
  ): Promise<boolean> {
    if (
      account.kind !== "taskies" ||
      !token ||
      !(error instanceof SyncError) ||
      error.status !== "signedOut"
    )
      return false;
    if (this.secret(account.id) !== token) return true;
    const { secrets } = await this.store.loadDevice();
    if (this.secret(account.id) !== token) return true;
    if (secrets.find(({ id }) => id === account.id)?.secret !== token) {
      // Another tab already replaced this token. Only this instance should stop using it.
      this.endLocalSession(account, error.message);
      return true;
    }
    await this.setSecret(account.id, undefined);
    return true;
  }

  /**
   * The row of what this device remembers of an account: under the server's address and the
   * username, so it stays when the account is removed here and added again.
   */
  private async memoryRow(account: Account): Promise<string> {
    await loadCrypto();
    const identity = this.secrets.get(identityKey(account.id));
    const known = readIdentity(identity);
    if (identity && !known?.vaultName) {
      throw new Error(
        "This connection was set up before this encryption upgrade. Set up a fresh development account to sync."
      );
    }
    const name = known?.vaultName ?? account.username ?? account.id;
    return `vault-memory:${memoryPlace(baseUrl(account.url), name)}`;
  }

  private async memory(account: Account): Promise<Memory> {
    const stored = this.secrets.get(await this.memoryRow(account));
    const memory = stored ? (JSON.parse(stored) as Memory) : null;
    this.memories.set(account.id, memory);
    return memory;
  }

  /** Stores what to remember of an account's vault, or forgets it (`null`). */
  private async recall(account: Account, memory: Memory): Promise<void> {
    const id = await this.memoryRow(account);
    this.memories.set(account.id, memory);
    const secret = memory ? JSON.stringify(memory) : undefined;
    if (this.secrets.get(id) === secret) return;
    const secrets: Rows<Secret> = secret ? { put: [{ id, secret }] } : { delete: [id] };
    await this.workspace.applyRemote({}, { secrets });
    if (secret) this.secrets.set(id, secret);
    else this.secrets.delete(id);
  }

  /** The key an account's files are uploaded under now. */
  private writing(account: Account): DataKey | undefined {
    return usableKey(account.state, this.key(account.id));
  }

  /** A Taskies account that only the person's devices can open, if any. */
  private encrypting(): Account | undefined {
    return this.state.accounts.find(
      (account) => this.memories.get(account.id)?.access === "end_to_end"
    );
  }

  /**
   * Why a CalDAV account cannot be added now (a Taskies account has encryption on, and CalDAV
   * servers hold the data in plain text), or `undefined`.
   */
  plainBlocked(kind: AccountKind): string | undefined {
    if (!plaintextAccount(kind)) return undefined;
    const encrypting = this.encrypting();
    if (!encrypting) return undefined;
    return `Only your devices can open ${encrypting.name}. Let the server open it in Settings, Accounts before adding a plaintext sync account.`;
  }

  /** Who can open an account, and whether this device can read it. */
  encryption(id: string): Encryption {
    const account = this.account(id);
    const state = readState(account?.state);
    return {
      access: this.memories.get(id)?.access,
      unlocked: usableKey(state, this.key(id)) !== undefined,
      pending: state.form !== state.vault,
    };
  }

  /**
   * The account's key vault as the last run or change read it, for the settings page;
   * `undefined` while it has none or none was read yet.
   */
  vault(id: string): VaultHeader | undefined {
    return this.headers.get(id);
  }

  /**
   * Whether the account's password slot no longer opens with its sign-in password: the server
   * says so (`stale`), or a sign-in's export key failed to open it here.
   */
  passwordStale(id: string): boolean {
    const header = this.headers.get(id);
    const slot = header && passwordSlot(header);
    return slot !== undefined && (slot.stale === true || this.stale.get(id) === (slot.salt ?? ""));
  }

  /** Keeps a vault header for the settings page. */
  private remember(id: string, header: VaultHeader): void {
    this.headers.set(id, header);
  }

  /** The epoch below which an account's vault is refused. */
  private seen(account: Account): number | null {
    return seenEpoch(this.memories.get(account.id) ?? null);
  }

  /** The Taskies account with encryption state, or a message for the user. */
  private taskies(id: string): Account {
    const account = this.account(id);
    if (account?.kind !== "taskies") {
      throw new Error("End-to-end encryption is only for Taskies accounts.");
    }
    return account;
  }

  /** The account's state and cached key, for changes that need an unlocked device. */
  private unlocked(id: string): { account: Account; state: TaskiesState; key: DataKey } {
    const account = this.taskies(id);
    const state = readState(account.state);
    const key = usableKey(account.state, this.key(id));
    if (!key) {
      throw new Error("Unlock this account on this device first.");
    }
    return { account, state, key };
  }

  /** The account's keys for shared lists, while it is unlocked here. */
  async groups(id: string, allowOffline = false): Promise<Groups> {
    await this.idle(id);
    const { account, key } = this.unlocked(id);
    const adapter = this.adapters[account.kind];
    if (!adapter?.groups) throw new Error("This account has no shared lists.");
    try {
      const access = this.memories.get(id)?.access ?? "end_to_end";
      return await adapter.groups(
        { account, secret: this.secrets.get(id) },
        key,
        access,
        allowOffline
      );
    } catch (error) {
      if (refused(error, "STEP_UP_REQUIRED")) throw new Error(FRESH);
      throw error;
    }
  }

  async checkListCache(id: string, list: string, action: ListCacheAction) {
    await this.idle(id);
    const saved = await this.persistedRun(id);
    if (!saved) throw new Error("This account is no longer connected.");
    const { account, snapshot, revision, metadata, pending } = saved;
    const state = readState(account.state);
    const group = await groupOf(account, list);
    const role = state.shares?.[list]?.role;
    if (
      account.kind !== "taskies" ||
      !group ||
      (action.kind === "approve" ? role !== "owner" : !isJoined(role)) ||
      !snapshot.projects.some((project) => project.id === list && project.account === id)
    ) {
      throw new Error("This device does not have access to the shared list.");
    }
    const groups = await this.groups(id);
    const result = await inspectListCache(
      groups,
      { account: id, list, group, cursor: state.cursor, snapshot, metadata, pending },
      state.listEvidence?.[list],
      action
    );
    const next = result.evidence
      ? {
          ...account,
          state: { ...state, listEvidence: { ...state.listEvidence, [list]: result.evidence } },
          updatedAt: Math.max(this.now(), account.updatedAt + 1),
        }
      : undefined;
    if (!next && !result.meta.length) return { count: 0 };
    await this.commitRemote(async () => {
      const committed = await this.workspace.applySync(
        result.records,
        {
          ...(next ? { accounts: { put: [next] } } : {}),
          ...(result.meta.length ? { meta: { put: result.meta } } : {}),
        },
        revision
      );
      if (committed === null) throw new Error("The shared list changed. Try again.");
      if (next) this.replaceAccount(next);
      for (const row of result.meta) this.rememberMeta(row);
    });
    return { count: result.meta.length, checkpoint: result.checkpoint };
  }

  /**
   * An account that only the person's devices can open is not mirrored to a server that reads it.
   */
  private requireNoPlaintext(): void {
    const plain = this.state.accounts.find((other) => plaintextAccount(other.kind));
    if (!plain) return;
    const kind = plain.kind === "caldav" ? "CalDAV" : plain.kind === "webdav" ? "WebDAV" : "DAVx⁵";
    throw new Error(
      `Remove the ${kind} account ${plain.name} first. Its projects can stay on this device as local projects.`
    );
  }

  /** The vault routes of an account's backend, and who asks. */
  private vaultClient(account: Account): { client: Vault; input: VaultInput } {
    const client = this.adapters[account.kind]?.vault;
    if (!client) throw new Error("End-to-end encryption is only for Taskies accounts.");
    return { client, input: { account, secret: this.secrets.get(account.id) } };
  }

  private async transferContext(
    account: Account,
    input: VaultInput,
    client: Vault
  ): Promise<TransferContext> {
    const identity = this.browserIdentity(account);
    if (!input.secret || !identity) throw new Error(REAUTH);
    const [header, retired] = await Promise.all([this.ownVault(account), client.retired(input)]);
    if (header.slots.some((slot) => slot.kind === "server")) {
      throw new Error("Device transfer is only for accounts with end-to-end encryption.");
    }
    return {
      origin: new URL(identity.server).origin,
      account: identity.subject,
      header,
      memory: this.memories.get(account.id) ?? null,
      retired,
    };
  }

  async beginVaultTransfer(id: string): Promise<PendingVaultTransfer> {
    this.requireNoPlaintext();
    const account = this.taskies(id);
    const { client, input } = this.vaultClient(account);
    const library = await import("@rsauth/vault");
    await library.loadVault();
    const context = await this.transferContext(account, input, client);
    if (input.secret !== this.secret(id)) throw new Error(REAUTH);
    const handle = new library.VaultTransfer(context);
    const request = handle.request();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      handle.free();
    };
    try {
      await client.startTransfer(input, request);
      return {
        code: handle.qr(),
        expiresAt: request.expiresAt * 1000,
        close,
        collect: async () => {
          if (closed) return false;
          if (input.secret !== this.secret(id)) throw new Error(REAUTH);
          const sealed = await client.collectTransfer(input, request.requestId);
          if (closed || !sealed) return false;
          const current = this.taskies(id);
          const fresh = await this.transferContext(current, input, client);
          if (closed) return false;
          if (input.secret !== this.secret(id)) throw new Error(REAUTH);
          this.requireNoPlaintext();
          const opened = handle.finish(fresh, sealed);
          close();
          const key = cachedKey(opened.keys);
          if (!key) throw new Error("The transferred encryption key could not be opened.");
          await this.recall(current, opened.memory);
          await this.saveKeys(current, this.changed(readState(current.state), fresh.header), key);
          return true;
        },
      };
    } catch (error) {
      close();
      throw error;
    }
  }

  async approveVaultTransfer(id: string, scanned: string): Promise<void> {
    const { account, key } = this.unlocked(id);
    const { client, input } = this.vaultClient(account);
    const library = await import("@rsauth/vault");
    await library.loadVault();
    const code = scanned.trim();
    const requestId = library.transferRequestId(code);
    const offer = await client.transferOffer(input, requestId);
    const context = await this.transferContext(account, input, client);
    if (input.secret !== this.secret(id)) throw new Error(REAUTH);
    const approval = library.approveTransfer(context, exportedKey(key), offer, code);
    await client.approveTransfer(input, approval);
  }

  async prepareEncryptionSetup(
    id: string
  ): Promise<{ recovery: string; confirm(): Promise<void> }> {
    await this.idle(id);
    this.requireNoPlaintext();
    const account = this.taskies(id);
    const { client, input } = this.vaultClient(account);
    const identity = this.browserIdentity(account);
    if (!input.secret || !identity) throw new Error(REAUTH);
    const absent = async () => {
      if ((await client.get(input)) || (await client.next(input)) !== 1) {
        await this.run(id, true);
        throw new Error("This account already has an encryption key. Unlock it to continue.");
      }
    };
    await absent();
    if (!(await client.endToEndByDefault(input))) {
      await this.run(id, true);
      throw new Error("The server no longer requires encryption setup for new accounts.");
    }
    await loadCrypto();
    const { vault, keys, recovery } = createPrivateVault(identity.subject);
    return {
      recovery,
      confirm: async () => {
        await this.idle(id);
        this.requireNoPlaintext();
        if (input.secret !== this.secret(id)) throw new Error(REAUTH);
        let header: VaultHeader;
        try {
          header = await client.create(input, vault);
        } catch (error) {
          if (!refused(error, "VAULT_EXISTS")) throw error;
          const current = await client.get(input);
          if (!current || current.kid !== keys.kid) {
            await this.run(id, true);
            throw new Error(
              "Another device set up encryption first. Unlock with its recovery key."
            );
          }
          header = current;
        }
        if (input.secret !== this.secret(id)) throw new Error(REAUTH);
        checkVault(header, keys, null);
        this.remember(id, header);
        const current = this.taskies(id);
        await this.saveKeys(current, this.changed(readState(current.state), header), keys);
      },
    };
  }

  /**
   * Reads the account's vault again. `undefined` means none: encryption is off. A vault this
   * device saw that is gone now is first checked by a sync, then reported.
   */
  private async readVault(account: Account): Promise<VaultHeader | undefined> {
    const { client, input } = this.vaultClient(account);
    const header = await client.get(input).catch(async (error: unknown) => {
      await this.expired(account, input.secret, error);
      throw error;
    });
    const key = usableKey(account.state, this.key(account.id));
    if (header && key && key.kid === header.kid) {
      // The same checks as a sync: the seal, and no epoch below the highest one stored.
      await loadCrypto();
      checkVault(header, key, this.seen(account));
    }
    if (header) this.remember(account.id, header);
    // A new snapshot, so the settings page shows the slots as they are now.
    this.set({});
    if (!header && readState(account.state).vault) {
      await this.run(account.id, true);
      throw new Error(MOVED);
    }
    return header;
  }

  /** The account's vault, for changes that only exist with one. */
  private async ownVault(account: Account): Promise<VaultHeader> {
    const header = await this.readVault(account);
    if (!header) throw new Error(NO_VAULT);
    return header;
  }

  /**
   * Sends a sealed change of the vault's slots, checks the header the server answers with, and
   * keeps it. A conflict (another device changed the vault) reads the vault again and asks the
   * user to retry.
   */
  private async changeKeys(
    account: Account,
    header: VaultHeader,
    keys: DataKey,
    edit: VaultEdit
  ): Promise<{ header: VaultHeader; recovery?: string }> {
    return this.sendChange(
      account,
      keys,
      await changeVault(header, keys, edit, this.seen(account))
    );
  }

  /** Sends a change made with `keys`, as `changeKeys` does. */
  private async sendChange(
    account: Account,
    keys: DataKey,
    edited: { change: VaultChange; header: VaultHeader; recovery?: string }
  ): Promise<{ header: VaultHeader; recovery?: string }> {
    const { client, input } = this.vaultClient(account);
    let stored: VaultHeader;
    try {
      stored = await client.change(input, edited.change);
    } catch (error) {
      throw await this.vaultProblem(account, input, error);
    }
    checkVault(stored, keys, edited.header.epoch);
    this.remember(account.id, stored);
    return { header: stored, recovery: edited.recovery };
  }

  /** A refused vault request as a message for the user. */
  private async vaultProblem(account: Account, input: VaultInput, error: unknown): Promise<Error> {
    await this.expired(account, input.secret, error);
    if (refused(error, "VAULT_CONFLICT")) {
      await this.readVault(account).catch(() => undefined);
      return new Error(CONFLICT);
    }
    if (refused(error, "LAST_SLOT")) return new Error(LAST_SLOT);
    if (refused(error, "PROOF_INVALID")) {
      return new Error(
        "The server did not accept this device's key. Sync this account and try again."
      );
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  /** Records that a slot unlocked, for its last use; a failure changes nothing. */
  private async markUsed(account: Account, slot: string): Promise<void> {
    const { client, input } = this.vaultClient(account);
    await client.used(input, slot).catch(() => undefined);
  }

  /** The state after a change of the vault's secrets: its key id. */
  private changed(state: TaskiesState, header: VaultHeader): TaskiesState {
    return { ...state, vault: header.kid };
  }

  /** Stores a new state and key, then syncs, which pushes what the state says is pending. */
  private async saveKeys(
    account: Account,
    state: TaskiesState,
    key: DataKey | undefined
  ): Promise<void> {
    const next = await this.keep(account, state, key);
    await this.run(next.id, true);
  }

  /** Stores a new state and key without syncing. */
  private async keep(
    account: Account,
    state: TaskiesState,
    key: DataKey | undefined,
    forgetMeta: string[] = []
  ): Promise<Account> {
    const next: Account = { ...account, state, updatedAt: this.now() };
    if (key) await this.hold(next, key);
    await this.workspace.applyRemote(
      {},
      {
        accounts: { put: [next] },
        ...(forgetMeta.length ? { meta: { delete: forgetMeta } } : {}),
      }
    );
    for (const id of forgetMeta) {
      this.meta.delete(id);
      this.attachmentRecords.delete(id);
    }
    this.replaceAccount(next);
    return next;
  }

  /**
   * Step one of replacing the key: a new key opened by `passphrase` and a new recovery key.
   * Changes nothing, so the user can still cancel after seeing the recovery key.
   */
  async prepareKey(id: string, passphrase: string): Promise<PreparedKey> {
    const { account, key } = this.unlocked(id);
    if (this.memories.get(id)?.access === "server") this.requireNoPlaintext();
    const { kid, epoch } = await this.ownVault(account);
    if (kid !== key.kid) throw new Error(MOVED);
    const { replacement, recovery } = await newKeys(passphrase);
    return { replacement, recovery, previous: { kid, epoch } };
  }

  /**
   * Step two, once the user saved the recovery key: puts the new key in the vault, then encrypts
   * every record and file with it. An interruption goes on with the next sync, here or on another
   * device that unlocks with the new passphrase; until then the old key still opens the rest,
   * through the new one. Security keys and the password have to be added again. The sharing key is
   * replaced in the same request. A server with two-factor authentication wants a recent second
   * step for that and answers `STEP_UP_REQUIRED` (a `VaultFailure`): nothing changed then.
   *
   * For an account that only the person's devices can open. It is also how an account becomes
   * one (`closeToServer`): the server had the old key, so it must not open anything newer.
   */
  async replaceKey(id: string, { replacement, previous }: PreparedKey): Promise<void> {
    await this.idle(id);
    const { account, state, key } = this.unlocked(id);
    await loadCrypto();
    const header = await this.ownVault(account);
    if (header.kid !== previous.kid || header.epoch !== previous.epoch) throw new Error(CONFLICT);
    const { client, input } = this.vaultClient(account);
    const closing = header.slots.some((slot) => slot.kind === "server");
    const access = this.memories.get(id)?.access ?? "end_to_end";
    const groups = await this.adapters[account.kind]?.groups?.(input, key, access);
    if (!groups) throw new Error("This account has no shared lists.");
    const rotate = async () => {
      const made = await groups.rotation(header, replacement, this.seen(account), closing);
      return {
        stored: await client.rotate(input, made.rotation),
        epoch: made.header.epoch,
        ring: made.ring,
      };
    };
    let result: Awaited<ReturnType<typeof rotate>>;
    try {
      result = await rotate().catch(async (error) => {
        if (!refused(error, "SHARING_CONFLICT")) throw error;
        return rotate();
      });
    } catch (error) {
      throw await this.vaultProblem(account, input, error);
    }
    const { stored, epoch, ring } = result;
    checkVault(stored, replacement.keys, epoch);
    // Remembered before anything else is read: from now on the server cannot claim to open it.
    await this.recall(account, {
      kid: stored.kid,
      epoch: stored.epoch,
      verifier: stored.verifier,
      access: "end_to_end",
    });
    this.adapters[account.kind]?.forget?.(id);
    this.remember(id, stored);
    this.stale.delete(id);
    const next = this.changed(state, stored);
    if (ring !== undefined) next.ring = ring;
    await this.saveKeys(account, next, replacement.keys);
  }

  /**
   * "The server can open my data": gives the server a copy of the key. Nothing is encrypted
   * again.
   */
  async openToServer(id: string): Promise<void> {
    await this.idle(id);
    const { account, state, key } = this.unlocked(id);
    await loadCrypto();
    const header = await this.ownVault(account);
    const { client, input } = this.vaultClient(account);
    const groups = await this.adapters[account.kind]?.groups?.(input, key, "end_to_end");
    if (!groups) throw new Error("This account has no shared lists.");
    const result = await this.changeKeys(account, header, key, {
      openToServer: { server: await client.serverKey(input), account: groups.user },
    });
    this.adapters[account.kind]?.forget?.(id);
    await this.saveKeys(account, this.changed(state, result.header), undefined);
  }

  /**
   * For somebody who has no way left to unlock: deletes what the server stored under the lost key
   * and starts over with a new one. The server asks for a recent sign-in.
   */
  async startOver(id: string, reviewedKid?: string): Promise<void> {
    await this.idle(id);
    const account = this.taskies(id);
    const header = await this.ownVault(account);
    if (reviewedKid !== undefined && reviewedKid !== header.kid) throw new Error(CONFLICT);
    const { client, input } = this.vaultClient(account);
    try {
      await client.startOver(input, header.kid);
    } catch (error) {
      throw await this.vaultProblem(account, input, error);
    }
    await this.forgetVault(account, true);
  }

  /** Forgets the key and what was remembered of the vault, and syncs from the start. */
  private async forgetVault(
    account: Account,
    startedOver: boolean,
    databaseRestored = false
  ): Promise<void> {
    const before = readState(account.state);
    const { shares } = before;
    const state = {
      cursor: 0,
      ...(shares ? { shares } : {}),
      ...(databaseRestored
        ? {
            databaseRestore: [
              ...new Set([...(before.databaseRestore ?? []), ...joinedLists(before)]),
            ],
          }
        : {}),
    };
    const id = account.id;
    const prefixes = [syncKey(id, "attachments", ""), blobKey(id, ""), uploadKey(id, "")];
    const forget = startedOver
      ? [...this.meta.keys()].filter((key) => prefixes.some((prefix) => key.startsWith(prefix)))
      : [];
    const marked = databaseRestored
      ? await this.keep(account, state, undefined, forget)
      : undefined;
    await this.drop(marked ?? account);
    await this.recall(marked ?? account, null);
    this.headers.delete(account.id);
    const next = marked ?? (await this.keep(account, state, undefined, forget));
    await this.run(next.id, true);
  }

  /**
   * The person confirmed that the account was started over, or that its key was replaced
   * (`UnprovenError`): forgets the key and what was remembered, and follows the server.
   */
  async confirmEnded(id: string): Promise<void> {
    await this.idle(id);
    const account = this.taskies(id);
    const status = this.state.status[id];
    if (!status?.unproven) return;
    await this.forgetVault(account, status.startedOver === true, status.databaseRestored);
  }

  async dismissRestoreReview(id: string): Promise<void> {
    await this.idle(id);
    const account = this.taskies(id);
    const state = readState(account.state);
    if (state.databaseRestore) state.restoreReview = [];
    else delete state.restoreReview;
    await this.keep(account, state, undefined);
  }

  /**
   * Syncs after the person restored a server backup. Its records may be under an earlier key,
   * which a device otherwise refuses, so this reads the account from the start.
   */
  async readRestored(id: string): Promise<void> {
    await this.idle(id);
    const account = this.taskies(id);
    const { form: _, ...state } = readState(account.state);
    await this.saveKeys(account, { ...state, restored: true }, undefined);
  }

  /** Wraps the key under a new passphrase; the data stays as it is. */
  async changePassphrase(id: string, passphrase: string): Promise<void> {
    await this.idle(id);
    const { account, state, key } = this.unlocked(id);
    await loadCrypto();
    const header = await this.ownVault(account);
    const result = await this.changeKeys(account, header, key, { passphrase });
    await this.saveKeys(account, this.changed(state, result.header), undefined);
  }

  /** Unlocks the account on this device with its passphrase, then syncs. */
  async unlock(id: string, passphrase: string): Promise<void> {
    await this.idle(id);
    const account = this.taskies(id);
    const state = readState(account.state);
    await loadCrypto();
    const header = await this.ownVault(account);
    let opened: Unlocked;
    try {
      opened = await unlockPassphrase(header, passphrase, this.seen(account));
    } catch (error) {
      if (isVaultError(error, "WrongSecret")) {
        throw new Error("The encryption passphrase is wrong.");
      }
      throw error;
    }
    await this.markUsed(account, opened.slot);
    await this.saveKeys(account, this.changed(state, header), opened.keys);
  }

  /**
   * Unlocks the account on this device with a security key or passkey (`docs/e2ee.md`, "Security
   * Keys"): one touch of any key that holds a slot for this device's relying party, then syncs.
   */
  async unlockKey(id: string): Promise<void> {
    await this.idle(id);
    const account = this.taskies(id);
    const state = readState(account.state);
    await loadCrypto();
    const header = await this.ownVault(account);
    let opened: Unlocked;
    try {
      const asserted = await getKey(unlockOptions(header, rpId(account.url)));
      opened = unlockSecurityKey(header, asserted, this.seen(account));
    } catch (error) {
      throw keyProblem(error);
    }
    await this.markUsed(account, opened.slot);
    await this.saveKeys(account, this.changed(state, header), opened.keys);
  }

  /**
   * Adds a security key or passkey as a way to unlock: the browser (or Credential Manager on
   * Android) makes a vault-only credential for this device's relying party, a second touch
   * evaluates it again, and the slot is sent only once that output opens it (some keys give
   * another output after creation).
   */
  async addKey(id: string, label: string): Promise<void> {
    await this.idle(id);
    const { account, state, key } = this.unlocked(id);
    await loadCrypto();
    const header = await this.ownVault(account);
    const rp = rpId(account.url);
    if (!isRpId(rp)) throw new Error("Security keys need a domain name, not an IP address.");
    const { options, salt } = securityKeyOptions(header, {
      rpId: rp,
      rpName: "Taskies",
      // Stable per vault and on every device; only its hash reaches the key.
      account: header.kid,
      name: account.name,
      display: `${account.name} encryption`,
    });
    const created = await createKey(options);
    let result: { header: VaultHeader };
    try {
      const made = readCreated(created);
      const asserted = await getKey(evaluationOptions(rp, made.credentialId, salt));
      const securityKey = {
        label: label.trim() || "Security key",
        rpId: rp,
        salt,
        created,
        asserted,
      };
      result = await this.changeKeys(account, header, key, { securityKey });
    } catch (error) {
      if (isVaultError(error, "WrongSecret")) {
        throw new Error(
          "The key answered differently the second time. Try again or use another key."
        );
      }
      throw keyProblem(error);
    }
    await this.saveKeys(account, this.changed(state, result.header), undefined);
  }

  /** Unlocks with a recovery key and sets a new passphrase. */
  async recover(id: string, recovery: string, passphrase: string): Promise<void> {
    await this.idle(id);
    const account = this.taskies(id);
    const state = readState(account.state);
    await loadCrypto();
    const header = await this.ownVault(account);
    let opened: Unlocked;
    try {
      opened = unlockRecovery(header, recovery, this.seen(account));
    } catch (error) {
      if (isVaultError(error, "WrongSecret")) throw new Error("The recovery key is wrong.");
      throw error;
    }
    const result = await this.changeKeys(account, header, opened.keys, { passphrase });
    await this.markUsed(account, opened.slot);
    await this.saveKeys(account, this.changed(state, result.header), opened.keys);
  }

  async prepareRecoveryKey(id: string, replace: string[]): Promise<PreparedRecoveryKey> {
    await this.idle(id);
    const { account, key } = this.unlocked(id);
    await loadCrypto();
    const header = await this.ownVault(account);
    const prepared = await changeVault(
      header,
      key,
      {
        newRecovery: true,
        remove: header.slots
          .filter((slot) => slot.kind === "recovery_key" && replace.includes(slot.id))
          .map(({ id: slot }) => slot),
      },
      this.seen(account)
    );
    if (!prepared.recovery) throw new Error("No recovery key was made. Try again.");
    return {
      account: id,
      previous: { kid: header.kid, epoch: header.epoch },
      ...prepared,
      recovery: prepared.recovery,
    };
  }

  async confirmRecoveryKey(id: string, prepared: PreparedRecoveryKey): Promise<void> {
    await this.idle(id);
    const { account, state, key } = this.unlocked(id);
    if (prepared.account !== id || prepared.previous.kid !== key.kid)
      throw new RecoveryKeyConflict();
    const current = await this.ownVault(account);
    if (current.kid !== prepared.previous.kid) throw new RecoveryKeyConflict();
    // A prior confirmation can have committed even if the device lost its response.
    if (current.epoch === prepared.header.epoch && current.seal === prepared.header.seal) {
      await this.saveKeys(account, this.changed(state, current), undefined);
      return;
    }
    if (current.epoch !== prepared.previous.epoch) throw new RecoveryKeyConflict();
    const result = await this.sendChange(account, key, prepared).catch((error: unknown) => {
      if (error instanceof Error && error.message === CONFLICT) throw new RecoveryKeyConflict();
      throw error;
    });
    if (
      result.header.epoch !== prepared.header.epoch ||
      result.header.seal !== prepared.header.seal
    ) {
      throw new RecoveryKeyConflict();
    }
    await this.saveKeys(account, this.changed(state, result.header), undefined);
  }

  /**
   * Removes a way to unlock (a slot) from the vault. The last recovery key stays: it is the way
   * back in when everything else is lost.
   */
  async removeSlot(id: string, slot: string): Promise<void> {
    await this.idle(id);
    const { account, state, key } = this.unlocked(id);
    await loadCrypto();
    const header = await this.ownVault(account);
    if (!header.slots.some((other) => other.kind === "recovery_key" && other.id !== slot)) {
      throw new Error(LAST_RECOVERY);
    }
    const result = await this.changeKeys(account, header, key, { remove: [slot] });
    if (!passwordSlot(result.header)) this.stale.delete(id);
    await this.saveKeys(account, this.changed(state, result.header), undefined);
  }

  // The sign-in password as a way to unlock (`docs/e2ee.md`, "Password Slot", rsauth ADR-016).
  // Each method takes the export key of an OPAQUE finish that just ran on this device and zeroes
  // it before returning, whatever happens.

  /**
   * Unlocks with the export key of the sign-in that just finished, without a prompt, when the
   * vault has a password slot the server does not mark stale; then syncs. A slot that does not
   * open with it is stale, and the unlock screen says so.
   */
  async unlockPassword(id: string, exportKey: Uint8Array): Promise<PasswordUnlock> {
    try {
      const account = this.account(id);
      if (account?.kind !== "taskies") return "none";
      if (usableKey(account.state, this.key(id))) return "none";
      await this.idle(id);
      await loadCrypto();
      const header = await this.readVault(this.taskies(id));
      const slot = header && passwordSlot(header);
      if (!header || !slot) return "none";
      if (slot.stale) return "stale";
      const current = this.taskies(id);
      let opened: Unlocked;
      try {
        opened = unlockPassword(header, exportKey, this.seen(current));
      } catch (error) {
        if (!isVaultError(error, "StalePassword")) throw error;
        this.stale.set(id, slot.salt ?? "");
        this.set({});
        return "stale";
      }
      this.stale.delete(id);
      await this.markUsed(current, opened.slot);
      await this.saveKeys(current, this.changed(readState(current.state), header), opened.keys);
      return "unlocked";
    } finally {
      exportKey.fill(0);
    }
  }

  /**
   * Adds the sign-in password as a way to unlock, or replaces the password slot (a stale one, or
   * after a password change), with the export key of the current password. Needs an unlocked
   * device, and another way to unlock next to it.
   */
  async addPassword(id: string, exportKey: Uint8Array): Promise<void> {
    try {
      await this.idle(id);
      const { account, state, key } = this.unlocked(id);
      await loadCrypto();
      const header = await this.ownVault(account);
      const result = await this.wrapped(account, header, key, exportKey);
      await this.saveKeys(account, this.changed(state, result.header), undefined);
    } finally {
      exportKey.fill(0);
    }
  }

  /**
   * Wraps the password slot again right after a password change, with the new password's export
   * key, so the new password unlocks. Without a password slot nothing changes; on a locked
   * device the slot turns stale, to be replaced after unlocking another way.
   */
  async rewrapPassword(id: string, exportKey: Uint8Array): Promise<PasswordRewrap> {
    try {
      const account = this.account(id);
      if (account?.kind !== "taskies") return "none";
      await this.idle(id);
      await loadCrypto();
      const current = this.taskies(id);
      const header = await this.readVault(current);
      if (!header || !passwordSlot(header)) return "none";
      const key = usableKey(current.state, this.key(id));
      if (!key) {
        this.stale.set(id, passwordSlot(header)?.salt ?? "");
        this.set({});
        return "stale";
      }
      const result = await this.wrapped(current, header, key, exportKey);
      await this.saveKeys(
        current,
        this.changed(readState(current.state), result.header),
        undefined
      );
      return "rewrapped";
    } finally {
      exportKey.fill(0);
    }
  }

  /**
   * Moves the password slot to a rekey's export key right after the sign-in that asked for it
   * (rsauth ADR-017): the rekey registered the same password under the server's current OPAQUE
   * setup, so the slot, still wrapped under the sign-in's export key `previous`, reads stale. It
   * opens with `previous` (unlocking this device if it was locked) and is wrapped again in place
   * with the rekey's `next`, in one change with the proof. A failed rewrap is logged and leaves
   * the slot stale, as a lost rewrap after a password change does; an unlock stands. Without a
   * vault or a password slot nothing changes. Zeroes both keys.
   */
  async rekeyPassword(id: string, previous: Uint8Array, next: Uint8Array): Promise<PasswordUnlock> {
    try {
      const account = this.account(id);
      if (account?.kind !== "taskies") return "none";
      await this.idle(id);
      await loadCrypto();
      const current = this.taskies(id);
      const header = await this.readVault(current);
      const slot = header && passwordSlot(header);
      if (!header || !slot) return "none";
      const held = usableKey(current.state, this.key(id));
      const key = held ?? (await this.openPassword(current, header, previous));
      if (!key) return "stale";
      await this.movePassword(id, header, key, next, !held);
      return held ? "none" : "unlocked";
    } finally {
      previous.fill(0);
      next.fill(0);
    }
  }

  /**
   * Opens the password slot with `exportKey` and keeps the key on this device, without syncing;
   * `undefined` when the slot does not open with it (stale).
   */
  private async openPassword(
    account: Account,
    header: VaultHeader,
    exportKey: Uint8Array
  ): Promise<DataKey | undefined> {
    let opened: Unlocked;
    try {
      opened = unlockPassword(header, exportKey, this.seen(account));
    } catch (error) {
      if (!isVaultError(error, "StalePassword")) throw error;
      this.stale.set(account.id, passwordSlot(header)?.salt ?? "");
      this.set({});
      return undefined;
    }
    await this.markUsed(account, opened.slot);
    await this.keep(account, this.changed(readState(account.state), header), opened.keys);
    return opened.keys;
  }

  /**
   * Wraps the password slot again with a rekey's export key, then syncs. A failure is logged
   * and leaves the slot stale; a device it `unlocked` still syncs.
   */
  private async movePassword(
    id: string,
    header: VaultHeader,
    key: DataKey,
    exportKey: Uint8Array,
    unlocked: boolean
  ): Promise<void> {
    const account = this.taskies(id);
    try {
      const wrapped = await this.wrapped(account, header, key, exportKey);
      await this.saveKeys(
        account,
        this.changed(readState(account.state), wrapped.header),
        undefined
      );
    } catch (error) {
      log("warn", "web.e2ee.password-rekey.failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
      this.stale.set(id, passwordSlot(header)?.salt ?? "");
      this.set({});
      if (unlocked) await this.run(id, true);
    }
  }

  /** Sends the vault change that wraps the key under the password slot of `exportKey`. */
  private async wrapped(
    account: Account,
    header: VaultHeader,
    key: DataKey,
    exportKey: Uint8Array
  ): Promise<{ header: VaultHeader }> {
    let edited: ReturnType<typeof wrapPassword>;
    try {
      edited = wrapPassword(header, key, exportKey, this.seen(account));
    } catch (error) {
      if (isVaultError(error, "OnlyPassword")) {
        throw new Error(ONLY_PASSWORD);
      }
      throw error;
    }
    const result = await this.sendChange(account, key, edited);
    this.stale.delete(account.id);
    return result;
  }

  private replaceAccount(account: Account): void {
    const others = this.state.accounts.filter((other) => other.id !== account.id);
    this.set({ accounts: byOrder([...others, account]) });
    this.links.check(account.id);
  }

  private setStatus(id: string, status: AccountStatus): void {
    if (!this.account(id)) return;
    if (status.status === "signedOut" || status.status === "locked") this.links.confirm(id, false);
    this.set({ status: { ...this.state.status, [id]: status } });
  }

  private set(patch: Partial<SyncState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
