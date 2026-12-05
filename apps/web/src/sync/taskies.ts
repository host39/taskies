// The Taskies API adapter (`docs/sync.md`, "Taskies API"): pushes outbox changes with their
// base `seq`, pulls everything after the cursor, and pages while the server says `more`.

import {
  apiRoutes,
  errorResponseSchema,
  MAX_PUSH,
  type PushChange,
  REQUEST_ID_HEADER,
  type SyncResponse,
  syncResponseSchema,
} from "@taskies/contracts";
import type { Change, Kind, SyncMeta } from "@web/store/types";
import { syncKey } from "@web/store/types";
import { baseUrl } from "@web/sync/auth";
import {
  type Adapter,
  chunks,
  type Fetch,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";

/** What a Taskies account keeps in `state`. */
export type TaskiesState = { cursor: number };

function readCursor(state: unknown): number {
  const cursor = (state as Partial<TaskiesState> | null)?.cursor;
  return typeof cursor === "number" && cursor >= 0 ? cursor : 0;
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

type Result = {
  remote: Change;
  /** New `seq` by outbox key. */
  seqs: Map<string, number>;
  done: string[];
  warnings: string[];
};

/** Adds one sync response to a run's result. `pushed` holds what this run sent, by key. */
function absorb(
  response: SyncResponse,
  account: string,
  pushed: ReadonlyMap<string, unknown>,
  result: Result
): void {
  for (const accepted of response.accepted) {
    const key = syncKey(account, accepted.kind as Kind, accepted.id);
    result.seqs.set(key, accepted.seq);
    result.done.push(key);
  }
  for (const rejected of response.rejected) {
    const key = syncKey(account, rejected.kind as Kind, rejected.id);
    result.done.push(key);
    if (rejected.reason === "conflict" && rejected.current) {
      // The server's copy is newer: store it instead of the local change.
      remoteRow(result.remote, rejected.kind as Kind, rejected.id, rejected.current.data);
      result.seqs.set(key, rejected.current.seq);
    } else {
      result.warnings.push(
        `A change to ${rejected.kind} was refused: ${rejected.message ?? rejected.reason}.`
      );
    }
  }
  for (const record of response.pull) {
    const key = syncKey(account, record.kind as Kind, record.id);
    result.seqs.set(key, record.seq);
    // An accepted change comes back in a later page while `more` is true: no-op.
    if (pushed.has(key) && same(pushed.get(key), record.data)) continue;
    remoteRow(result.remote, record.kind as Kind, record.id, record.data);
  }
}

export class TaskiesAdapter implements Adapter {
  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {}

  async run({ account, secret, changes, meta, now }: RunInput): Promise<RunOutput> {
    if (!secret) throw new SyncError("Sign in to sync this account.", "signedOut");
    let cursor = readCursor(account.state);
    const pushed = new Map<string, unknown>();
    const push: PushChange[] = changes.map(({ entry, data }) => {
      pushed.set(entry.id, data);
      const updatedAt = data && typeof data.updatedAt === "number" ? data.updatedAt : now;
      return {
        kind: entry.kind,
        id: entry.record,
        data: data as PushChange["data"],
        updatedAt,
        base: meta.get(entry.id) ?? null,
      };
    });
    const result: Result = { remote: {}, seqs: new Map(), done: [], warnings: [] };
    const batches = chunks(push, MAX_PUSH);
    let next = 0;
    let more = false;
    do {
      const batch = batches[next++] ?? [];
      const response = await this.post(account.url, secret, cursor, batch);
      absorb(response, account.id, pushed, result);
      cursor = response.cursor;
      more = response.more;
    } while (more || next < batches.length);
    const metaRows: SyncMeta[] = [...result.seqs].map(([id, seq]) => ({ id, seq }));
    return {
      state: { cursor } satisfies TaskiesState,
      remote: result.remote,
      meta: metaRows,
      done: result.done,
      warnings: result.warnings,
    };
  }

  private async post(
    url: string,
    token: string,
    cursor: number,
    push: PushChange[]
  ): Promise<SyncResponse> {
    let response: Response;
    try {
      response = await this.fetcher(`${baseUrl(url)}${apiRoutes.sync}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [REQUEST_ID_HEADER]: crypto.randomUUID(),
        },
        body: JSON.stringify(push.length ? { cursor, push } : { cursor }),
      });
    } catch {
      throw new SyncError("The server cannot be reached.", "offline");
    }
    const json: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const body = errorResponseSchema.safeParse(json).data;
      const text = body?.error ?? `The server answered ${response.status}.`;
      if (response.status === 401) {
        throw new SyncError("Your session ended. Sign in again.", "signedOut");
      }
      if (response.status === 429) {
        throw new SyncError(text, "error", retryAfter(response, body?.details));
      }
      throw new SyncError(text, "error");
    }
    const parsed = syncResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new SyncError("The server sent an answer this app does not understand.", "error");
    }
    return parsed.data;
  }
}
