import { type AppBackupSettings, MAX_KEEP, type Schedule } from "@web/backups/app";
import { useAppBackupState, useAppBackups } from "@web/backups/hooks";
import { type BackupFolder, canPick, type StoredBackup } from "@web/backups/shelf";
import { download, formatSize } from "@web/components/Backup/backup";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import {
  PrefButton,
  PrefChoice,
  PrefGroup,
  PrefItem,
  PrefSwitch,
  PrefTime,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { toClock, toMinute } from "@web/sync/backups";
import { useCallback, useEffect, useState } from "react";
import {
  LuArchive,
  LuArchiveRestore,
  LuCalendarClock,
  LuDownload,
  LuFolderOpen,
  LuKeyRound,
  LuLock,
  LuPaperclip,
} from "react-icons/lu";

const SCHEDULES: { value: Schedule; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "daily", label: "Every day" },
  { value: "weekly", label: "Every week" },
];

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

function when(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * "Automatic backups": backup files of this device's data on a schedule, kept on the device
 * while the app runs, with "Back up now", a list, download, and restore (`docs/backup.md`,
 * "App Backups").
 */
export function AppBackups() {
  const backups = useAppBackups();
  const state = useAppBackupState();
  const { run } = useUi();
  const [list, setList] = useState<StoredBackup[]>([]);
  const [shown, setShown] = useState<string>();
  const [picked, setPicked] = useState<StoredBackup>();
  const [scheduled, setScheduled] = useState<Exclude<Schedule, "off">>();
  const [configuring, setConfiguring] = useState(false);
  const [folder, setFolder] = useState<BackupFolder>();
  const shelf = backups?.shelf;
  const pickable = shelf && canPick(shelf) ? shelf : undefined;

  const refresh = useCallback(async () => {
    if (backups) setList(await backups.shelf.list());
  }, [backups]);

  useEffect(() => {
    pickable
      ?.folder()
      .then(setFolder)
      .catch(() => undefined);
  }, [pickable]);

  // The list changes with every backup, scheduled or not.
  useEffect(() => {
    void refresh();
    return backups?.subscribe(() => void refresh());
  }, [backups, refresh]);

  if (!backups || !state) return null;
  const { settings, status } = state;
  const save = (change: Partial<AppBackupSettings>) =>
    run(async () => {
      const password = await backups.configure({ ...settings, ...change });
      if (password) setShown(password);
    });
  const changeSchedule = (schedule: Schedule) => {
    if (schedule !== "off" && settings.schedule === "off" && !settings.encrypt) {
      setScheduled(schedule);
    } else {
      void save({ schedule });
    }
  };
  const configureSchedule = async (encrypt: boolean) => {
    if (!scheduled || configuring) return;
    setConfiguring(true);
    try {
      if (await save({ schedule: scheduled, encrypt })) setScheduled(undefined);
    } finally {
      setConfiguring(false);
    }
  };
  const keeps = [1, 3, 7, 14, 30, MAX_KEEP];
  const line = status.failedAt
    ? `Last backup failed at ${when(status.failedAt)}: ${status.error ?? "unknown error"}`
    : [
        status.lastAt ? `Last ${when(status.lastAt)}` : "No backup yet",
        settings.schedule !== "off" && status.nextAt ? `next ${when(status.nextAt)}` : undefined,
      ]
        .filter(Boolean)
        .join(", ");

  return (
    <PrefGroup title="Automatic Backups">
      {pickable && (
        <PrefButton
          icon={<LuFolderOpen aria-hidden size={24} />}
          title="Backup Folder"
          summary={folder?.path ?? "…"}
          aria-description="Choose the backup folder"
          onClick={() =>
            run(async () => {
              const chosen = await pickable.pick();
              if (chosen) setFolder(chosen);
              await refresh();
            })
          }
          action={
            folder && !folder.default ? (
              <button
                type="button"
                className="pref-text-button"
                onClick={() =>
                  run(async () => {
                    setFolder(await pickable.reset());
                    await refresh();
                  })
                }
              >
                Use Default
              </button>
            ) : undefined
          }
        />
      )}
      <PrefChoice
        icon={<LuCalendarClock aria-hidden size={24} />}
        title="Schedule"
        value={settings.schedule}
        choices={SCHEDULES}
        summary={`${SCHEDULES.find((choice) => choice.value === settings.schedule)?.label} · ${line}`}
        onChange={changeSchedule}
      />
      {settings.schedule !== "off" && (
        <PrefTime
          title="Time"
          value={toClock(settings.minute)}
          onChange={(time) => save({ minute: toMinute(time) })}
        />
      )}
      {settings.schedule === "weekly" && (
        <PrefChoice
          title="Day"
          value={settings.weekday}
          choices={WEEKDAYS.map((label, value) => ({ value, label }))}
          onChange={(weekday) => save({ weekday })}
        />
      )}
      <PrefChoice
        title="Backups to Keep"
        value={settings.keep}
        choices={keeps.map((count) => ({ value: count, label: String(count) }))}
        onChange={(keep) => save({ keep })}
      />
      <PrefSwitch
        icon={<LuPaperclip aria-hidden size={24} />}
        title="Include Attachment Files"
        checked={settings.attachments}
        onChange={(attachments) => save({ attachments })}
      />
      <PrefSwitch
        icon={<LuLock aria-hidden size={24} />}
        title="Encrypt"
        summary={
          settings.encrypt
            ? "With a password kept on this device"
            : "Anyone with a backup file can read it"
        }
        checked={settings.encrypt}
        onChange={(encrypt) => save({ encrypt })}
      />
      {settings.encrypt && (
        <PrefButton
          icon={<LuKeyRound aria-hidden size={24} />}
          title="Show the Backup Password"
          summary="Write it down: a downloaded backup opens only with it"
          onClick={() => run(async () => setShown(await backups.password()))}
        />
      )}
      {shown && (
        <PrefItem
          icon={<LuKeyRound aria-hidden size={24} />}
          title={<code className="select-all">{shown}</code>}
          summary="The backup password. Save it somewhere safe; it is not shown again unless you ask."
          end={
            <button type="button" className="pref-text-button" onClick={() => setShown(undefined)}>
              Hide
            </button>
          }
        />
      )}
      <PrefButton
        icon={<LuArchive aria-hidden size={24} />}
        tone="accent"
        title="Back Up Now"
        onClick={() =>
          run(async () => {
            await backups.backUp();
            await refresh();
          })
        }
      />
      {list.map((backup) => (
        <PrefButton
          key={backup.name}
          icon={<LuArchiveRestore aria-hidden size={24} />}
          title={when(backup.createdAt)}
          summary={`${formatSize(backup.size)}${backup.encrypted ? " · encrypted" : ""}`}
          aria-label={`Restore the backup of ${when(backup.createdAt)}`}
          onClick={() => setPicked(backup)}
          action={
            <button
              type="button"
              className="pref-icon-button"
              aria-label={`Download the backup of ${when(backup.createdAt)}`}
              onClick={() =>
                run(async () =>
                  download(
                    await backups.shelf.read(backup.name),
                    backup.name,
                    backup.encrypted ? "application/octet-stream" : "application/zip"
                  )
                )
              }
            >
              <LuDownload aria-hidden size={20} />
            </button>
          }
        />
      ))}
      <Dialog
        open={scheduled !== undefined}
        onClose={() => {
          if (!configuring) setScheduled(undefined);
        }}
        label="Set Up Automatic Backups"
        className="md:w-[min(31rem,calc(100vw-2rem))]"
      >
        <div className="space-y-3 p-5">
          <h2 className="text-base font-bold">Set Up Automatic Backups</h2>
          <p className="text-sm text-muted">
            A password protects the contents of the backup. Taskies will generate one for you to
            save.
          </p>
          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <button
              type="button"
              className="secondary-button"
              disabled={configuring}
              onClick={() => setScheduled(undefined)}
              data-autofocus
            >
              Cancel
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={configuring}
              onClick={() => void configureSchedule(false)}
            >
              Schedule Without Password
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={configuring}
              onClick={() => void configureSchedule(true)}
            >
              Encrypt and Schedule
            </button>
          </div>
        </div>
      </Dialog>
      <ConfirmDialog
        open={picked !== undefined}
        title="Restore this backup?"
        confirm="Restore"
        onCancel={() => setPicked(undefined)}
        onConfirm={() => {
          const chosen = picked;
          setPicked(undefined);
          if (chosen) run(async () => backups.restore(chosen.name));
        }}
      >
        {picked && (
          <p>
            This device's data goes back to {when(picked.createdAt)}, replacing everything since;
            synced accounts then sync the change. You can undo it right after.
          </p>
        )}
      </ConfirmDialog>
    </PrefGroup>
  );
}
