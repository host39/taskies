// The sync engine (`docs/sync.md`, "Client Engine"). It records every local write in the
// outbox, runs each account on its own (a failing account never blocks another), hands the
// account's outbox entries to its adapter, and stores what comes back without an outbox entry
// or an undo step.

import {
  type Account,
  type AccountKind,
  type Attachment,
  createAccount,
  type NewAccount,
} from "@taskies/wasm";
import { log } from "@web/logging";
import {
  blobKey,
  type Change,
  DEVICE_SETTINGS,
  type Device,
  type DeviceChange,
  KINDS,
  type Kind,
  type OutboxEntry,
  type Rows,
  SETTINGS,
  type Secret,
  type Settings,
  type Snapshot,
  type Store,
  type SyncMeta,
  syncKey,
} from "@web/store/types";
import { accountsFor, outboxEntries } from "@web/sync/outbox";
import {
  type AccountStatus,
  type Adapter,
  type Files,
  type Outgoing,
  type Row,
  SyncError,
} from "@web/sync/types";
import type { Workspace } from "@web/workspace/workspace";

/** Wait after the last local write before a run. */
export const DEBOUNCE = 2_000;
/** Time between scheduled runs. */
export const INTERVAL = 5 * 60_000;

export type SyncState = {
  accounts: Account[];
  status: Record<string, AccountStatus>;
};

export type Options = {
  now?: () => number;
  id?: () => string;
  /** Timers and browser events; tests leave them out and call `run` themselves. */
  schedule?: boolean;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    for (const field of DEVICE_SETTINGS) delete rest[field];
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
  const own: Partial<Settings> = {};
  for (const field of DEVICE_SETTINGS) {
    if (local[field] !== undefined) own[field] = local[field];
  }
  return { ...row, ...own } as Row;
}

export class Sync {
  private state: SyncState;
  private readonly listeners = new Set<() => void>();
  private readonly secrets: Map<string, string>;
  private readonly outbox: Map<string, OutboxEntry>;
  private readonly meta: Map<string, number>;
  private readonly running = new Set<string>();
  private readonly again = new Set<string>();
  private readonly holdUntil = new Map<string, number>();
  private version: number;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private readonly cleanup: (() => void)[] = [];
  private readonly now: () => number;
  private readonly id: () => string;

  constructor(
    private readonly workspace: Workspace,
    device: Device,
    private readonly adapters: Partial<Record<AccountKind, Adapter>>,
    options: Options = {}
  ) {
    this.now = options.now ?? Date.now;
    this.id = options.id ?? (() => crypto.randomUUID());
    this.secrets = new Map(device.secrets.map((secret) => [secret.id, secret.secret]));
    this.outbox = new Map(device.outbox.map((entry) => [entry.id, entry]));
    this.meta = new Map(device.meta.map((row) => [row.id, row.seq]));
    this.version = Math.max(this.now(), ...device.outbox.map((entry) => entry.version + 1));
    this.state = {
      accounts: byOrder(device.accounts),
      status: Object.fromEntries(
        device.accounts.map((account) => [account.id, { status: "syncing" } as AccountStatus])
      ),
    };
    workspace.track({
      record: (before, after, change) => this.record(before, after, change),
      written: (written) => this.written(written),
    });
  }

  static async open(
    workspace: Workspace,
    store: Store,
    adapters: Partial<Record<AccountKind, Adapter>>,
    options: Options = {}
  ): Promise<Sync> {
    const sync = new Sync(workspace, await store.loadDevice(), adapters, options);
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
    this.workspace.track(undefined);
  }

  /** Runs every account ("Sync now"), each on its own. */
  async runAll(force = false): Promise<void> {
    await Promise.all(this.state.accounts.map((account) => this.run(account.id, force)));
  }

  // Outbox

  private record(before: Snapshot, after: Snapshot, change: Change): DeviceChange | undefined {
    const accounts = new Set(this.state.accounts.map((account) => account.id));
    const entries = outboxEntries(before, after, change, accounts, this.version++);
    return entries.length ? { outbox: { put: entries } } : undefined;
  }

  private written(device: DeviceChange | undefined): void {
    const entries = device?.outbox?.put ?? [];
    if (!entries.length) return;
    for (const entry of entries) this.outbox.set(entry.id, entry);
    if (this.cleanup.length) {
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => void this.runAll(), DEBOUNCE);
    }
    this.emit();
  }

  // Runs

  /**
   * Syncs one account. A run that starts while another runs for the same account is queued
   * once. `force` ignores a server's request to wait (a 429), for "Sync now".
   */
  async run(id: string, force = false): Promise<void> {
    if (this.running.has(id)) {
      this.again.add(id);
      return;
    }
    const account = this.account(id);
    const adapter = account && this.adapters[account.kind];
    if (!account || !adapter) return;
    if (!force && (this.holdUntil.get(id) ?? 0) > this.now()) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.setStatus(id, { status: "offline", message: "This device is offline." });
      return;
    }
    this.running.add(id);
    this.setStatus(id, { ...this.state.status[id], status: "syncing" });
    try {
      await this.once(account, adapter);
    } finally {
      this.running.delete(id);
    }
    if (this.again.delete(id)) await this.run(id);
  }

  private async once(account: Account, adapter: Adapter): Promise<void> {
    const entries = [...this.outbox.values()].filter((entry) => entry.account === account.id);
    const versions = new Map(entries.map((entry) => [entry.id, entry.version]));
    try {
      const output = await adapter.run({
        account,
        secret: this.secrets.get(account.id),
        changes: this.outgoing(account.id, entries),
        meta: this.meta,
        snapshot: this.workspace.snapshot(),
        now: this.now(),
      });
      // Local edits made during the run win over what it brought in; they go out next time.
      const changed = (id: string) => {
        const entry = this.outbox.get(id);
        return entry !== undefined && entry.version !== versions.get(id);
      };
      const remote = this.incoming(account.id, output.remote, changed);
      const done = output.done.filter((id) => versions.has(id) && !changed(id));
      const current = this.account(account.id);
      if (!current) return; // Removed during the run.
      const next: Account = { ...current, state: output.state, updatedAt: this.now() };
      await this.workspace.applyRemote(remote, {
        accounts: { put: [next] },
        outbox: { delete: done },
        meta: { put: output.meta },
      });
      for (const id of done) this.outbox.delete(id);
      for (const row of output.meta) this.meta.set(row.id, row.seq);
      this.replaceAccount(next);
      const warnings = [...output.warnings];
      if (adapter.files) warnings.push(...(await this.uploads(next, adapter.files)));
      this.holdUntil.delete(account.id);
      this.setStatus(account.id, {
        status: "synced",
        syncedAt: this.now(),
        message: warnings.length ? warnings.join(" ") : undefined,
      });
    } catch (error) {
      this.fail(account.id, error);
    }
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
    const local = new Set(await this.workspace.blobIds());
    const pending = [...owned.values()].filter(
      (attachment) =>
        local.has(attachment.id) &&
        !this.meta.has(blobKey(account.id, attachment.id)) &&
        !this.outbox.has(syncKey(account.id, "attachments", attachment.id))
    );
    const warnings: string[] = [];
    const uploaded: SyncMeta[] = [];
    try {
      for (const attachment of pending) {
        const bytes = await this.workspace.blob(attachment.id);
        if (!bytes) continue;
        try {
          const secret = this.secrets.get(account.id);
          if (await files.upload({ account, secret, attachment, bytes })) {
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
   * Fetches the bytes of an attachment that is not on this device from its account's server and
   * keeps them. Resolves `undefined` when no account stores the file.
   */
  async download(id: string): Promise<ArrayBuffer | undefined> {
    for (const account of this.state.accounts) {
      const files = this.adapters[account.kind]?.files;
      if (!files || !this.attachments(account.id).has(id)) continue;
      const bytes = await files.download({ account, secret: this.secrets.get(account.id), id });
      await this.workspace.saveBlob(id, bytes);
      await this.markUploaded([{ id: blobKey(account.id, id), seq: 1 }]);
      return bytes;
    }
    return undefined;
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
      });
      return;
    }
    log("error", "web.sync.run.failed", { error: message(error) });
    this.setStatus(id, {
      ...this.state.status[id],
      status: "error",
      message: `Sync failed: ${message(error)}`,
    });
  }

  /** The records of the outbox entries as they are now, `null` where gone from the account. */
  private outgoing(account: string, entries: OutboxEntry[]): Outgoing[] {
    const snapshot = this.workspace.snapshot();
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

  /**
   * What a run brought in, ready to store: projects join the account, settings keep this
   * device's own fields, and records with newer local edits are left alone.
   */
  private incoming(account: string, remote: Change, changed: (id: string) => boolean): Change {
    const result: Change = {};
    const local = this.workspace.settings();
    for (const kind of KINDS) {
      const rows = remote[kind] as Rows<Row> | undefined;
      if (!rows) continue;
      const keep = (id: string) => !changed(syncKey(account, kind, id));
      const put = (rows.put ?? [])
        .filter((row) => keep(row.id))
        .map((row) => adopt(kind, row, account, local));
      const remove = (rows.delete ?? []).filter(keep);
      if (put.length || remove.length) {
        (result[kind] as Rows<Row>) = { put, delete: remove };
      }
    }
    return result;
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
    const order = this.state.accounts.reduce((max, other) => Math.max(max, other.order + 1), 0);
    const account = { ...createAccount({ ...input, order }, this.id(), this.now()), state };
    const secrets: Rows<Secret> = secret ? { put: [{ id: account.id, secret }] } : {};
    this.replaceAccount(account);
    if (secret) this.secrets.set(account.id, secret);
    const bound = this.bind(projects, account.id);
    await this.workspace.applyRemote(bound, { accounts: { put: [account] }, secrets });
    this.setStatus(account.id, { status: "syncing" });
    await this.run(account.id, true);
    return account;
  }

  /** Projects made for a new account (CalDAV calendars) join it. */
  private bind(change: Change, account: string): Change {
    const projects = change.projects?.put?.map((project) => ({ ...project, account }));
    return projects ? { ...change, projects: { ...change.projects, put: projects } } : change;
  }

  /** Stores a new token or password (`undefined` signs out) and syncs. */
  async setSecret(id: string, secret: string | undefined): Promise<void> {
    if (secret) this.secrets.set(id, secret);
    else this.secrets.delete(id);
    await this.workspace.applyRemote(
      {},
      { secrets: secret ? { put: [{ id, secret }] } : { delete: [id] } }
    );
    if (secret) {
      this.holdUntil.delete(id);
      await this.run(id, true);
    } else {
      this.setStatus(id, { status: "signedOut", message: "Signed out." });
    }
  }

  async renameAccount(id: string, name: string): Promise<void> {
    const account = this.account(id);
    if (!account || !name.trim()) return;
    const next = { ...account, name: name.trim(), updatedAt: this.now() };
    await this.workspace.applyRemote({}, { accounts: { put: [next] } });
    this.replaceAccount(next);
  }

  /**
   * Disconnects an account. Its projects stay on the device as local ones (`keep`) or are
   * deleted from it; nothing changes on the server or in other accounts.
   */
  async removeAccount(id: string, keep: boolean): Promise<void> {
    const owned = this.workspace.accountRecords(id);
    const projects = new Set(owned.projects?.delete ?? []);
    const change: Change = keep
      ? {
          projects: {
            put: this.workspace
              .snapshot()
              .projects.filter((project) => projects.has(project.id))
              .map((project) => {
                const { account: _, ...rest } = project;
                return rest;
              }),
          },
        }
      : owned;
    const settings = this.workspace.settings();
    if (settings.homeAccount === id || settings.defaultAccount === id) {
      const next: Settings = { ...settings };
      if (next.homeAccount === id) delete next.homeAccount;
      if (next.defaultAccount === id) delete next.defaultAccount;
      change.settings = { put: [next] };
    }
    const outbox = [...this.outbox.values()].filter((entry) => entry.account === id);
    const prefix = `${id}|`;
    const meta = [...this.meta.keys()].filter((key) => key.startsWith(prefix));
    await this.workspace.applyRemote(change, {
      accounts: { delete: [id] },
      secrets: { delete: [id] },
      outbox: { delete: outbox.map((entry) => entry.id) },
      meta: { delete: meta },
    });
    for (const entry of outbox) this.outbox.delete(entry.id);
    for (const key of meta) this.meta.delete(key);
    this.secrets.delete(id);
    const { [id]: _, ...status } = this.state.status;
    this.set({ accounts: this.state.accounts.filter((account) => account.id !== id), status });
  }

  private replaceAccount(account: Account): void {
    const others = this.state.accounts.filter((other) => other.id !== account.id);
    this.set({ accounts: byOrder([...others, account]) });
  }

  private setStatus(id: string, status: AccountStatus): void {
    if (!this.account(id)) return;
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
