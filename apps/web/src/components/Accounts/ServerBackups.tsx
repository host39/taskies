import type { Account } from "@taskies/wasm";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import {
  PrefButton,
  PrefChoice,
  PrefGroup,
  PrefItem,
  PrefTime,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import {
  type BackupInfo,
  type BackupOverview,
  type BackupPreview,
  type BackupSettings,
  ServerBackups as Client,
  describeCounts,
  describeSize,
  toClock,
  toMinute,
} from "@web/sync/backups";
import { useSync } from "@web/sync/hooks";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  LuArchive,
  LuArchiveRestore,
  LuCalendarClock,
  LuHistory,
  LuTrash2,
  LuTriangleAlert,
} from "react-icons/lu";

type Schedule = "off" | "daily" | "weekly";

const SCHEDULES: { value: Schedule; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "daily", label: "Every day" },
  { value: "weekly", label: "Every week" },
];

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const TRIGGER: Record<string, string> = {
  manual: "Backed up by hand",
  scheduled: "Scheduled",
  restore: "Before a restore",
};

/** "Dec 11, 2026, 3:00 AM". */
function when(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** This device's time zone, for new settings. */
function zone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * Server backups of a Taskies account: a schedule, how many to keep, "Back up now", and a
 * one-click restore of a listed backup after a preview (`docs/backup.md`, "Server Backups").
 */
export function ServerBackups({ account }: { account: Account }) {
  const sync = useSync();
  const { run } = useUi();
  const token = sync?.secret(account.id);
  const client = useMemo(
    () => (token ? new Client(account.url, token) : undefined),
    [account.url, token]
  );
  const [overview, setOverview] = useState<BackupOverview>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const encrypted = sync?.encryption(account.id).enabled;
  const [picked, setPicked] = useState<BackupPreview>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    if (!client) return;
    try {
      setOverview(await client.overview());
      setError(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!client) return null;
  if (!overview) {
    return error ? (
      <PrefGroup title="Server Backups">
        <PrefItem
          icon={<LuTriangleAlert aria-hidden size={24} />}
          title="Backups unavailable"
          summary={error}
        />
      </PrefGroup>
    ) : null;
  }
  if (!overview.enabled) {
    return (
      <PrefGroup title="Server Backups">
        <PrefItem
          icon={<LuArchive aria-hidden size={24} />}
          title="Not set up on this server"
          summary="The server's operator turns server backups on with a backup key."
        />
      </PrefGroup>
    );
  }

  const settings = overview.settings;
  const save = (change: Partial<BackupSettings>) =>
    run(async () => {
      const next = { ...settings, ...change };
      // A first schedule takes this device's time zone.
      if (change.schedule && settings.schedule === "off") next.zone = zone();
      setOverview(await client.save(next));
    });
  const keeps = [...new Set([1, 3, 7, 14, 30, overview.maxKeep])]
    .filter((count) => count <= overview.maxKeep)
    .sort((a, b) => a - b);
  const status = overview.failedAt
    ? `Last backup failed at ${when(overview.failedAt)}: ${overview.error ?? "unknown error"}`
    : overview.nextAt
      ? `Next backup ${when(overview.nextAt)}`
      : "No backup scheduled";

  return (
    <PrefGroup title="Server Backups">
      <PrefChoice
        icon={<LuCalendarClock aria-hidden size={24} />}
        title="Schedule"
        value={settings.schedule as Schedule}
        choices={SCHEDULES}
        summary={`${SCHEDULES.find((choice) => choice.value === settings.schedule)?.label ?? "Off"} · ${status}`}
        onChange={(schedule) => save({ schedule })}
      />
      {settings.schedule !== "off" && (
        <PrefTime
          title="Time"
          value={toClock(settings.minute)}
          onChange={(time) => save({ minute: toMinute(time), zone: zone() })}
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
      <PrefButton
        icon={<LuArchive aria-hidden size={24} />}
        tone="accent"
        title="Back Up Now"
        onClick={() =>
          run(async () => {
            await client.backUp();
            await load();
          })
        }
      />
      {encrypted && overview.backups.some((backup) => !backup.encrypted) && (
        <PrefButton
          icon={<LuTrash2 aria-hidden size={24} />}
          title="Delete Older Server Backups"
          summary="Backups made without end-to-end encryption remain readable to the server operator."
          onClick={() => setConfirmDelete(true)}
        />
      )}
      <ConfirmDialog
        open={confirmDelete}
        title="Delete Older Server Backups?"
        confirm="Delete Permanently"
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          run(async () => {
            try {
              setOverview(await client.deleteReadable());
            } catch (failure) {
              await load();
              throw failure;
            }
          });
        }}
      >
        This permanently deletes this account’s server backups made without end-to-end encryption,
        including any restore undo copies made that way. You cannot undo this.
      </ConfirmDialog>
      {overview.backups.map((backup) => (
        <BackupRow
          key={backup.id}
          backup={backup}
          onPick={() => run(async () => setPicked(await client.preview(backup.id)))}
        />
      ))}
      <ConfirmDialog
        open={picked !== undefined}
        title="Restore this backup?"
        confirm="Restore"
        onCancel={() => setPicked(undefined)}
        onConfirm={() => {
          const chosen = picked;
          setPicked(undefined);
          if (!chosen) return;
          run(async () => {
            await client.restore(chosen.backup.id);
            await load();
            await sync?.readRestored(account.id);
          });
        }}
      >
        {picked && <RestoreText preview={picked} />}
      </ConfirmDialog>
    </PrefGroup>
  );
}

function BackupRow({ backup, onPick }: { backup: BackupInfo; onPick: () => void }) {
  return (
    <PrefButton
      icon={<LuHistory aria-hidden size={24} />}
      title={when(backup.createdAt)}
      summary={`${TRIGGER[backup.trigger] ?? backup.trigger} · ${describeCounts(backup.counts)} · ${describeSize(backup.size)}`}
      end={<LuArchiveRestore aria-hidden size={20} />}
      aria-label={`Restore the backup of ${when(backup.createdAt)}`}
      onClick={onPick}
    />
  );
}

function RestoreText({ preview }: { preview: BackupPreview }) {
  return (
    <>
      <p>
        This account goes back to {when(preview.backup.createdAt)}:{" "}
        {describeCounts(preview.backup.counts)}. It has {describeCounts(preview.current)} now.
        Changes since then are replaced on every device.
      </p>
      <p className="mt-2">The current state is backed up first, so you can undo this.</p>
      {preview.keyChanged && (
        <p className="mt-2 text-overdue">
          The encryption key changed since this backup. Its records open if the key was replaced,
          and are then encrypted with the current one. If encryption was turned off or on since,
          they may not open.
        </p>
      )}
    </>
  );
}
