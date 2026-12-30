// Scheduled app backups (`docs/backup.md`, "App Backups"): the device's own data, written as a
// backup file on a schedule while the app runs, kept on the device with a retention count, and
// restored from a list. Works for every account kind, because it backs up this device's store.

import { type Shelf, type StoredBackup, shelfName } from "@web/backups/shelf";
import { attachmentFiles, loadBackupModule, nextFrame } from "@web/components/Backup/backup";
import { log } from "@web/logging";
import type { Store } from "@web/store/types";
import { APP_VERSION } from "@web/version";
import { INBOX, type Workspace } from "@web/workspace/workspace";

export type Schedule = "off" | "daily" | "weekly";

export type AppBackupSettings = {
  schedule: Schedule;
  /** Minutes after local midnight. */
  minute: number;
  /** 0 is Monday. */
  weekday: number;
  keep: number;
  attachments: boolean;
  /** Encrypt with the password kept in the device's secret store. */
  encrypt: boolean;
};

export type AppBackupStatus = {
  lastAt?: number;
  failedAt?: number;
  error?: string;
  nextAt?: number;
};

export type AppBackupState = { settings: AppBackupSettings; status: AppBackupStatus };

export class BackupPasswordRequired extends Error {}

/** The most backups kept on a device. */
export const MAX_KEEP = 50;

const KEY = "taskies.appBackups";
/** The id of the backup password in the device's secret store. */
export const SECRET = "backup:app";
/** How often the app looks for a due backup while it runs. */
const CHECK_MS = 60_000;

export const DEFAULTS: AppBackupSettings = {
  schedule: "off",
  minute: 12 * 60,
  weekday: 0,
  keep: 7,
  attachments: true,
  encrypt: false,
};

/**
 * The first slot strictly after `after` in the device's time zone, or `undefined` when the
 * schedule is off. Missed slots are not made up one by one: callers ask after the current time.
 */
export function nextSlot(settings: AppBackupSettings, after: number): number | undefined {
  if (settings.schedule === "off") return undefined;
  const start = new Date(after);
  for (let day = 0; day < 9; day++) {
    const slot = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() + day,
      Math.floor(settings.minute / 60),
      settings.minute % 60
    );
    const weekday = (slot.getDay() + 6) % 7;
    if (settings.schedule === "weekly" && weekday !== settings.weekday) continue;
    if (slot.getTime() > after) return slot.getTime();
  }
  return undefined;
}

/** A password of 24 letters and digits (about 140 bits), easy to write down. */
export function generatePassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const chars = [...bytes].map((byte) => alphabet[byte % alphabet.length]);
  return [0, 6, 12, 18].map((at) => chars.slice(at, at + 6).join("")).join("-");
}

type Listener = () => void;

/**
 * Where the schedule is also saved for a run outside the web view (Android's background
 * worker), which records its outcome there.
 */
export type ScheduleLink = {
  load(): Promise<AppBackupState | undefined>;
  save(state: AppBackupState): Promise<void>;
};

export class AppBackups {
  private listeners = new Set<Listener>();
  private state: AppBackupState;
  private running: Promise<StoredBackup> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private link: ScheduleLink | undefined;

  constructor(
    private readonly workspace: Workspace,
    private readonly store: Pick<Store, "loadDevice" | "createSecret">,
    readonly shelf: Shelf,
    private readonly storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
    private readonly now: () => number = Date.now,
    private readonly loadModule: typeof loadBackupModule = loadBackupModule
  ) {
    this.state = this.load();
  }

  private load(): AppBackupState {
    try {
      const saved = JSON.parse(this.storage.getItem(KEY) ?? "null") as AppBackupState | null;
      if (saved?.settings) {
        return { settings: { ...DEFAULTS, ...saved.settings }, status: saved.status ?? {} };
      }
    } catch {
      // A damaged entry starts over.
    }
    return { settings: { ...DEFAULTS }, status: {} };
  }

  private set(state: AppBackupState): void {
    this.state = state;
    this.storage.setItem(KEY, JSON.stringify(state));
    this.link
      ?.save(state)
      .catch((error: unknown) =>
        log("warn", "web.backups.schedule-save.failed", { error: String(error) })
      );
    for (const listener of this.listeners) listener();
  }

  /**
   * Shares the schedule with a run outside the web view, and takes the outcome of its runs
   * since the app last saw them: the later backup or failure wins, and the next slot is planned
   * again in local time.
   */
  async connect(link: ScheduleLink): Promise<void> {
    this.link = link;
    const saved = await link.load().catch(() => undefined);
    const { status } = this.state;
    const latest = (state?: AppBackupStatus) => Math.max(state?.lastAt ?? 0, state?.failedAt ?? 0);
    const next = nextSlot(this.state.settings, this.now());
    if (saved?.status && latest(saved.status) > latest(status)) {
      const { lastAt, failedAt, error } = saved.status;
      this.set({ ...this.state, status: { ...status, lastAt, failedAt, error, nextAt: next } });
    } else {
      this.set({ ...this.state, status: { ...status, nextAt: status.nextAt ?? next } });
    }
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): AppBackupState => this.state;

  /** Returns a newly created password so the user can save a copy. */
  async configure(settings: AppBackupSettings): Promise<string | undefined> {
    if (settings.keep < 1 || settings.keep > MAX_KEEP) {
      throw new Error(`Keep between 1 and ${MAX_KEEP} backups.`);
    }
    const shown = settings.encrypt ? await this.ensurePassword() : undefined;
    this.set({
      settings,
      status: { ...this.state.status, nextAt: nextSlot(settings, this.now()) },
    });
    await this.prune();
    return shown;
  }

  async password(): Promise<string | undefined> {
    const device = await this.store.loadDevice();
    return device.secrets.find((secret) => secret.id === SECRET)?.secret;
  }

  private async ensurePassword(): Promise<string | undefined> {
    if (await this.password()) return;
    const password = generatePassword();
    if (await this.store.createSecret({ id: SECRET, secret: password })) return password;
  }

  /** Looks for a due backup now and every minute while the app runs. */
  start(): void {
    if (this.timer) return;
    const check = () => {
      this.tick().catch((error: unknown) =>
        log("warn", "web.backups.tick.failed", { error: String(error) })
      );
    };
    this.timer = setInterval(check, CHECK_MS);
    check();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Runs the scheduled backup when it is due: once, however many slots were missed. */
  async tick(): Promise<boolean> {
    const { settings, status } = this.state;
    const now = this.now();
    if (settings.schedule === "off" || status.nextAt === undefined || status.nextAt > now) {
      return false;
    }
    try {
      await this.backUp();
    } catch {
      // `backUp` kept the failure for the settings page.
    }
    this.set({ ...this.state, status: { ...this.state.status, nextAt: nextSlot(settings, now) } });
    return true;
  }

  /** Writes a backup now. One at a time: a second call waits for the first. */
  backUp(): Promise<StoredBackup> {
    this.running ??= this.write().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async write(): Promise<StoredBackup> {
    const { settings } = this.state;
    const now = this.now();
    try {
      const backup = await this.loadModule();
      const { files } = settings.attachments
        ? await attachmentFiles(this.workspace)
        : { files: [] };
      const password = settings.encrypt ? await this.password() : undefined;
      if (settings.encrypt && !password) {
        throw new Error(
          "The backup password is missing on this device. Turn encryption off and on."
        );
      }
      await nextFrame();
      const bytes = backup.exportBackup(
        this.workspace.snapshot(),
        {
          app: APP_VERSION,
          now,
          projects: null,
          attachments: settings.attachments,
          password: password ?? null,
        },
        files
      );
      const name = shelfName(now, password !== undefined);
      await this.shelf.write(name, bytes);
      this.set({
        ...this.state,
        status: { ...this.state.status, lastAt: now, failedAt: undefined, error: undefined },
      });
      await this.prune();
      return { name, createdAt: now, size: bytes.length, encrypted: password !== undefined };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      log("warn", "web.backups.write.failed", { error: text });
      this.set({ ...this.state, status: { ...this.state.status, failedAt: now, error: text } });
      throw error;
    }
  }

  /** Deletes the oldest backups past the retention count; never the newest. */
  async prune(): Promise<void> {
    const keep = Math.max(1, this.state.settings.keep);
    const backups = await this.shelf.list();
    for (const backup of backups.slice(keep)) await this.shelf.remove(backup.name);
  }

  /**
   * Returns this device to a backup (replace, after the same checks as an import). The import
   * is one step the app can undo.
   */
  async restore(name: string, archivePassword?: string): Promise<void> {
    const backup = await this.loadModule();
    const bytes = await this.shelf.read(name);
    const encrypted = backup.isEncryptedBackup(bytes);
    const password = encrypted ? (archivePassword ?? (await this.password())) : undefined;
    if (encrypted && !password) {
      throw new BackupPasswordRequired("Enter the password used to encrypt this backup.");
    }
    await nextFrame();
    let opened: ReturnType<typeof backup.openBackup>;
    try {
      opened = backup.openBackup(bytes, password);
    } catch (error) {
      if (
        encrypted &&
        error instanceof Error &&
        error.message === "The password is wrong, or the backup is damaged."
      ) {
        throw new BackupPasswordRequired(error.message);
      }
      throw error;
    }
    const plan = backup.planImport(opened.data, this.workspace.snapshot(), {
      mode: "replace",
      now: this.now(),
      inbox: INBOX,
    });
    const files = opened.attachments.map((file) => ({
      id: file.id,
      bytes: file.bytes.slice().buffer as ArrayBuffer,
    }));
    await this.workspace.importBackup(plan.change, files);
  }
}
