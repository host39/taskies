// Server backups of a Taskies account (`docs/backup.md`, "Server Backups"): the settings, the
// list, "Back up now", a preview, and a restore. The server takes and keeps the backups; the
// app only asks.

import {
  apiRoutes,
  type BackupInfo,
  type BackupOverview,
  type BackupPreview,
  type BackupSettings,
  backupInfoSchema,
  backupOverviewSchema,
  backupPreviewSchema,
  detailsResponseSchema,
  errorResponseSchema,
  type RestoreResult,
  restoreResultSchema,
} from "@taskies/contracts";
import { baseUrl } from "@web/sync/auth";
import { accountRequest } from "@web/sync/request";
import type { z } from "zod";

export type { BackupInfo, BackupOverview, BackupPreview, BackupSettings, RestoreResult };

type Fetch = typeof fetch;

async function request<T>(
  url: string,
  token: string,
  path: string,
  schema: z.ZodType<T>,
  init: { method?: string; body?: unknown } = {},
  fetcher: Fetch = fetch
): Promise<T> {
  let response: Response;
  try {
    response = await accountRequest(fetcher, `${baseUrl(url)}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new Error("The server cannot be reached.");
  }
  const json: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const body = errorResponseSchema.safeParse(json).data;
    throw new Error(body?.error ?? `The server answered ${response.status}.`);
  }
  return detailsResponseSchema(schema).parse(json).data as T;
}

/** The server's backup client for one account. */
export class ServerBackups {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetcher: Fetch = (input, init) => fetch(input, init)
  ) {}

  overview(): Promise<BackupOverview> {
    return request(this.url, this.token, apiRoutes.backups, backupOverviewSchema, {}, this.fetcher);
  }

  deleteReadable(): Promise<BackupOverview> {
    return request(
      this.url,
      this.token,
      `${apiRoutes.backups}/readable`,
      backupOverviewSchema,
      { method: "DELETE" },
      this.fetcher
    );
  }

  save(settings: BackupSettings): Promise<BackupOverview> {
    return request(
      this.url,
      this.token,
      apiRoutes.backupSettings,
      backupOverviewSchema,
      { method: "PUT", body: settings },
      this.fetcher
    );
  }

  backUp(): Promise<BackupInfo> {
    return request(
      this.url,
      this.token,
      apiRoutes.backups,
      backupInfoSchema,
      { method: "POST" },
      this.fetcher
    );
  }

  preview(id: string): Promise<BackupPreview> {
    return request(
      this.url,
      this.token,
      `${apiRoutes.backups}/${encodeURIComponent(id)}/preview`,
      backupPreviewSchema,
      {},
      this.fetcher
    );
  }

  restore(id: string): Promise<RestoreResult> {
    return request(
      this.url,
      this.token,
      `${apiRoutes.backups}/${encodeURIComponent(id)}/restore`,
      restoreResultSchema,
      { method: "POST", body: { confirm: true } },
      this.fetcher
    );
  }
}

/** "09:30" for a minute of the day. */
export function toClock(minute: number): string {
  const hours = Math.floor(minute / 60);
  return `${String(hours).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/** The minute of the day of "HH:MM". */
export function toMinute(clock: string): number {
  const [hours = 0, minutes = 0] = clock.split(":").map(Number);
  return hours * 60 + minutes;
}

/** "12 tasks, 3 projects, 2 attachments" from a backup's counts. */
export function describeCounts(counts: Record<string, number>): string {
  const names: [string, string, string][] = [
    ["tasks", "task", "tasks"],
    ["projects", "project", "projects"],
    ["attachments", "attachment", "attachments"],
  ];
  return names
    .map(([kind, one, many]) => {
      const count = counts[kind] ?? 0;
      return `${count} ${count === 1 ? one : many}`;
    })
    .join(", ");
}

/** "1.2 MB" for a byte count. */
export function describeSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
