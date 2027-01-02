// Scheduled app backups (`docs/backup.md`, "App Backups"): the device's own data, written as a
// backup file on a schedule while the app runs, kept on the device with a retention count, and
// restored from a list. Works for every account kind, because it backs up this device's store.

import { isDeviceId, type Shelf, type StoredBackup, shelfName } from "@web/backups/shelf";
import { attachmentFiles, loadBackupModule, nextFrame } from "@web/components/Backup/backup";
import { newId } from "@web/ids";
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

export type AppBackupState = {
  settings: AppBackupSettings;
  status: AppBackupStatus;
  deviceId?: string;
};

export class BackupPasswordRequired extends Error {}

/** The most backups kept on a device. */
export const MAX_KEEP = 50;

const KEY = "taskies.appBackups";
const DEVICE_KEY = "taskies.backup-device";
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

  private publish(state: AppBackupState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  private async set(state: AppBackupState): Promise<void> {
    this.storage.setItem(KEY, JSON.stringify(state));
    this.publish(state);
    await this.link
      ?.save({ ...state, deviceId: this.deviceId() })
      .catch((error: unknown) =>
        log("warn", "web.backups.schedule-save.failed", { error: String(error) })
      );
  }

  private locked<Result>(job: () => Promise<Result>): Promise<Result> {
    const locks = globalThis.navigator?.locks;
    return locks ? locks.request(KEY, job) : job();
  }

  private storageChanged = ({ key, storageArea }: StorageEvent): void => {
    if (key !== KEY && key !== null) return;
    if (storageArea && storageArea !== this.storage) return;
    this.publish(this.load());
  };

  /**
   * Shares the schedule with a run outside the web view, and takes the outcome of its runs
   * since the app last saw them: the later backup or failure wins, and the next slot is planned
   * again in local time.
   */
  async connect(link: ScheduleLink): Promise<void> {
    this.link = link;
    await this.locked(async () => {
      const saved = await link.load().catch(() => undefined);
      if (isDeviceId(saved?.deviceId)) this.storage.setItem(DEVICE_KEY, saved.deviceId);
      const state = this.load();
      const { status } = state;
      const latest = (current?: AppBackupStatus) =>
        Math.max(current?.lastAt ?? 0, current?.failedAt ?? 0);
      const next = nextSlot(state.settings, this.now());
      const outcome = saved?.status;
      const statusToSave =
        outcome && latest(outcome) > latest(status)
          ? { ...outcome, nextAt: next }
          : { ...status, nextAt: status.nextAt ?? next };
      await this.set({ ...state, status: statusToSave });
    });
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): AppBackupState => this.state;

  /** Returns a newly created password so the user can save a copy. */
  configure(change: Partial<AppBackupSettings>): Promise<string | undefined> {
    return this.locked(async () => {
      const settings = { ...this.load().settings, ...change };
      if (!Number.isSafeInteger(settings.keep) || settings.keep < 1 || settings.keep > MAX_KEEP) {
        throw new Error(`Keep between 1 and ${MAX_KEEP} backups.`);
      }
      const shown = settings.encrypt ? await this.ensurePassword() : undefined;
      const current = this.load();
      const next = { ...current.settings, ...change };
      const reschedule =
        next.schedule !== current.settings.schedule ||
        next.minute !== current.settings.minute ||
        next.weekday !== current.settings.weekday;
      const nextAt =
        !reschedule && current.status.nextAt !== undefined
          ? current.status.nextAt
          : nextSlot(next, this.now());
      await this.set({ settings: next, status: { ...current.status, nextAt } });
      await this.prune(next.keep);
      return shown;
    });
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

  private deviceId(): string {
    const saved = this.storage.getItem(DEVICE_KEY);
    if (isDeviceId(saved)) return saved;
    const id = newId().replaceAll("-", "");
    this.storage.setItem(DEVICE_KEY, id);
    return id;
  }

  /** Looks for a due backup now and every minute while the app runs. */
  start(): void {
    if (this.timer) return;
    globalThis.addEventListener?.("storage", this.storageChanged);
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
    globalThis.removeEventListener?.("storage", this.storageChanged);
  }

  /** Runs the scheduled backup when it is due: once, however many slots were missed. */
  tick(): Promise<boolean> {
    return this.locked(async () => {
      const { settings, status } = this.load();
      if (
        settings.schedule === "off" ||
        status.nextAt === undefined ||
        status.nextAt > this.now()
      ) {
        return false;
      }
      try {
        await this.write(settings, status.nextAt);
      } catch {
        // The failure is reported in the backup settings.
      }
      return true;
    });
  }

  /** Writes a backup now. One at a time: a second call waits for the first. */
  backUp(): Promise<StoredBackup> {
    this.running ??= this.locked(() => this.write(this.load().settings)).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async saveOutcome(
    status: AppBackupStatus,
    now: number,
    slot?: number
  ): Promise<AppBackupState> {
    const state = this.load();
    const nextAt =
      slot !== undefined && slot === state.status.nextAt
        ? nextSlot(state.settings, now)
        : state.status.nextAt;
    const next = { ...state, status: { ...state.status, ...status, nextAt } };
    await this.set(next);
    return next;
  }

  private async write(settings: AppBackupSettings, slot?: number): Promise<StoredBackup> {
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
      const snapshot = this.workspace.snapshot();
      const deviceId = this.deviceId();
      const hasData =
        snapshot.tasks.length ||
        snapshot.projects.some((project) => !project.inbox) ||
        snapshot.labels.length ||
        snapshot.filters.length;
      if (
        !hasData &&
        (await this.shelf.list()).some((file) => file.deviceId === deviceId && file.size > 0)
      ) {
        throw new Error("There is no workspace data to back up. Existing backups were kept.");
      }
      const bytes = backup.exportBackup(
        snapshot,
        {
          app: APP_VERSION,
          now,
          projects: null,
          attachments: settings.attachments,
          password: password ?? null,
        },
        files
      );
      if (!bytes.length) throw new Error("The backup was empty. Existing backups were kept.");
      const name = shelfName(now, password !== undefined, deviceId, newId().replaceAll("-", ""));
      await this.shelf.write(name, bytes);
      const next = await this.saveOutcome(
        { lastAt: now, failedAt: undefined, error: undefined },
        now,
        slot
      );
      await this.prune(next.settings.keep, name);
      return { name, createdAt: now, size: bytes.length, encrypted: password !== undefined };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      log("warn", "web.backups.write.failed", { error: text });
      await this.saveOutcome({ failedAt: now, error: text }, now, slot);
      throw error;
    }
  }

  /** Deletes the oldest backups past the retention count; never the newest. */
  private async prune(requested: number, writtenName?: string): Promise<void> {
    const keep = Number.isSafeInteger(requested)
      ? Math.min(MAX_KEEP, Math.max(1, requested))
      : DEFAULTS.keep;
    const deviceId = this.deviceId();
    const backups = (await this.shelf.list()).filter(
      (backup) => backup.deviceId === deviceId && backup.size > 0
    );
    if (
      backups.length <= keep ||
      (writtenName && !backups.some(({ name }) => name === writtenName))
    ) {
      return;
    }
    const smallest = Math.min(...backups.slice(0, keep).map((backup) => backup.size));
    for (const backup of backups.slice(keep)) {
      if (backup.size <= smallest * 2) await this.shelf.remove(backup.name);
    }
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
