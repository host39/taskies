import {
  apiRoutes,
  type PushChange,
  type SyncResponse,
  syncRequestSchema,
  syncResponseSchema,
} from "@taskies/contracts";
import { AuthError, isStep, setupStatus, signIn, wipe } from "@web/sync/auth";
import type { Fetch } from "@web/sync/types";
import { z } from "zod";

export class PeerError extends Error {
  constructor(
    message: string,
    readonly status = 0
  ) {
    super(message);
    this.name = "PeerError";
  }
}

/** Canonical server identity for a user-entered address (domain model/link.rs). */
export function peerBase(address: string): string {
  const value = address.trim();
  const invalid = new PeerError(
    "Enter an HTTPS server address without credentials, query or fragment."
  );
  if (
    !/^https?:\/\/[^/]+/i.test(value) ||
    /[?#\\]|\p{Cc}/u.test(value) ||
    value.split("/")[2].includes("@")
  )
    throw invalid;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw invalid;
  const base = url.href.replace(/\/+$/, "");
  if (base.length > 2048) throw invalid;
  return base;
}

const capability = z.object({ app: z.literal("habits"), enabled: z.literal(true) });
const account = z.object({
  data: z.object({
    id: z
      .string()
      .min(1)
      .refine((id) => id.trim() === id),
    pending: z.literal(false),
    disabled: z.literal(false).optional(),
  }),
});
const INVALID_PAGE = "Habits returned an invalid sync response.";

function failure(status: number): PeerError {
  if (status === 401) return new PeerError("Sign in to Habits again.", status);
  if (status === 403) return new PeerError("This Habits server does not allow the link.", status);
  return new PeerError("Could not connect to Habits. Check the server and try again.", status);
}

function key({ kind, id }: Pick<PushChange, "kind" | "id">): string {
  return JSON.stringify([kind, id]);
}

function valid({ kind, id, data }: Pick<PushChange, "kind" | "id" | "data">): boolean {
  return (
    (kind === "habits" || kind === "completions") &&
    /^[a-zA-Z0-9._~-]{1,200}$/.test(id) &&
    id !== "." &&
    id !== ".." &&
    (data === null || (typeof data === "object" && !Array.isArray(data) && data.id === id))
  );
}

function checkRejected(page: SyncResponse, pending: Set<string>): void {
  const invalid = new PeerError(INVALID_PAGE);
  for (const change of page.rejected) {
    if (!pending.delete(key(change))) throw invalid;
    if (change.reason === "conflict") {
      if (!change.current?.seq || !valid({ ...change, data: change.current.data })) throw invalid;
    } else if (change.reason !== "invalid" || change.current) throw invalid;
  }
  if (pending.size) throw invalid;
}

// Accepted revisions may exceed the cursor on a partial page. A conflict
// winner can also appear in pull, or be older than the requested cursor.
function checkPage(page: SyncResponse, cursor: number, pending: Set<string>): void {
  const invalid = new PeerError(INVALID_PAGE);
  if (page.cursor < cursor || (page.more && page.cursor === cursor) || page.pull.length > 1000)
    throw invalid;
  const accepted = new Set<string>();
  for (const change of page.accepted) {
    if (
      !pending.delete(key(change)) ||
      change.seq <= cursor ||
      (!page.more && change.seq > page.cursor)
    )
      throw invalid;
    accepted.add(key(change));
  }
  checkRejected(page, pending);
  checkPull(page, cursor, accepted);
}

function checkPull(page: SyncResponse, cursor: number, seen: Set<string>): void {
  const invalid = new PeerError(INVALID_PAGE);
  let previous = cursor;
  for (const row of page.pull) {
    if (!valid(row) || seen.has(key(row)) || row.seq <= previous || row.seq > page.cursor)
      throw invalid;
    seen.add(key(row));
    previous = row.seq;
  }
}

export class Peer {
  private readonly server: string;

  constructor(
    server: string,
    private readonly signal: AbortSignal,
    private readonly fetcher: Fetch = (url, init) => fetch(url, init)
  ) {
    this.server = peerBase(server);
  }

  private readonly request: Fetch = async (url, init) => {
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]);
    // Tauri uses maxRedirections instead of the browser's redirect option.
    const options = {
      ...init,
      signal,
      maxRedirections: 0,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    } as const;
    try {
      signal.throwIfAborted();
      const response = await this.fetcher(url, options);
      signal.throwIfAborted();
      if (response.ok && !response.redirected) return response;
      // Do not pass an untrusted error body to auth (including its rekey logs).
      await response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: response.redirected ? 502 : response.status });
    } catch {
      throw failure(0);
    }
  };

  private async json(path: string, init: RequestInit): Promise<unknown> {
    const response = await this.request(this.server + path, init);
    if (!response.ok) throw failure(response.status);
    const data: unknown = await response.json().catch(() => {
      throw new PeerError("Could not read the Habits response.");
    });
    if (this.signal.aborted) throw failure(0);
    return data;
  }

  async enabled(): Promise<void> {
    const result = await this.json("/api/v1/links/taskies", { method: "GET" });
    if (!capability.safeParse(result).success) throw failure(403);
  }

  async pair(username: string, password: string): Promise<{ token: string; userId: string }> {
    await this.enabled();
    try {
      const setup = await setupStatus(this.server, this.request);
      if (setup.needsSetup || !setup.methods.includes("password"))
        throw new PeerError("Habits password sign-in is unavailable.");
      const signed = await signIn(this.server, { username, password }, this.request);
      wipe(signed);
      signed.rekey?.drop();
      const { outcome } = signed;
      if (isStep(outcome))
        throw new PeerError("This Habits account requires another sign-in step.");
      if (
        this.signal.aborted ||
        outcome.user.pending ||
        !outcome.user.id ||
        outcome.user.id.trim() !== outcome.user.id
      )
        throw failure(403);
      return { token: outcome.token, userId: outcome.user.id };
    } catch (error) {
      if (error instanceof AuthError) {
        if (error.status === 401)
          throw new PeerError("Check your Habits username and password.", 401);
        throw failure(error.status);
      }
      throw error;
    }
  }

  async subject(token: string): Promise<string> {
    const result = await this.json(apiRoutes.me, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    const user = account.safeParse(result);
    if (!user.success) throw failure(401);
    return user.data.data.id;
  }

  async exchange(token: string, cursor: number, push: PushChange[]): Promise<SyncResponse> {
    const request = syncRequestSchema.safeParse({ cursor, push });
    const pending = new Set(push.map(key));
    if (!request.success || pending.size !== push.length || !push.every(valid))
      throw new PeerError("Invalid Habits changes.");
    const result = await this.json(apiRoutes.sync, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "X-Taskies-Link": "1",
      },
      body: JSON.stringify(request.data),
    });
    const parsed = syncResponseSchema.safeParse(result);
    if (!parsed.success) throw new PeerError(INVALID_PAGE);
    checkPage(parsed.data, cursor, pending);
    return parsed.data;
  }

  async logout(token: string): Promise<void> {
    const response = await this.request(this.server + apiRoutes.logout, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw failure(response.status);
  }
}
