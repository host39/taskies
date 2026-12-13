// The WebDAV adapter (`docs/sync.md`, "WebDAV"): a folder on any WebDAV server holds one JSON
// file per record of the account, in a folder per kind, and the attachments' bytes in `files/`.
// Every decision (the layout, the record files and their checks, the sync plans, the conflict
// rule) is in `@taskies/wasm/webdav`; this module does the HTTP with `fetch` and Basic auth and
// keeps the ETag of every file in the account's `state`.

import type { Attachment } from "@taskies/wasm";
import {
  blobHref,
  confirmUpload,
  etagsBody,
  folderHref,
  folderHrefs,
  joinHref,
  loadWebdav,
  type Multistatus,
  mergeFiles,
  parseMultistatus,
  planFolder,
  planUploads,
  type RecordKind,
  recordKinds,
  resolveUpload,
  rootHref,
  type WebdavFetched,
  type WebdavKey,
  type WebdavOutgoing,
  type WebdavRequest,
  type WebdavState,
} from "@taskies/wasm/webdav";
import { log } from "@web/logging";
import { type Change, type Kind, syncKey } from "@web/store/types";
import { basic, DavClient } from "@web/sync/dav";
import {
  type Adapter,
  type Fetch,
  type FileInput,
  type Files,
  type Outgoing,
  type RunInput,
  type RunOutput,
  remoteRow,
  SyncError,
} from "@web/sync/types";

/** Where the settings page sends users whose WebDAV server does not allow this site. */
export const WEBDAV_HELP = "https://github.com/host39/taskies/blob/main/docs/sync.md#webdav";

/** Files fetched at the same time. */
const PARALLEL = 6;

type Client = DavClient<Multistatus>;

function createClient(fetcher: Fetch, url: string, username: string, password: string): Client {
  return new DavClient(fetcher, url, basic(username, password), {
    name: "WebDAV",
    help: WEBDAV_HELP,
    join: joinHref,
    parse: parseMultistatus,
  });
}

export function readState(state: unknown): WebdavState {
  const read = state as Partial<WebdavState> | null;
  const items = read?.items && typeof read.items === "object" ? read.items : {};
  return { ready: read?.ready === true, items };
}

/** Runs `task` on every item, at most `limit` at a time, keeping the order. */
async function pool<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Makes a folder (`MKCOL`). One that is already there is fine; a missing parent means the
 * account's folder is gone or was never made.
 */
async function makeFolder(client: Client, href: string, url: string): Promise<void> {
  const response = await client.send("MKCOL", href);
  await response.text();
  if (response.ok || response.status === 405) return;
  if (response.status === 409) {
    throw new SyncError(
      `The folder ${rootHref(url)} or one of its parents does not exist on the server. Make it there, or connect another folder.`,
      "error"
    );
  }
  throw new SyncError(
    `The WebDAV server answered ${response.status} when making the folder ${href}.`,
    "error"
  );
}

/**
 * Checks that a folder can hold Taskies data before the account is added: the folders are made
 * (or found), so a wrong address, password or CORS setup shows up at once.
 */
export async function connect(
  url: string,
  username: string,
  password: string,
  fetcher: Fetch = (input, init) => fetch(input, init)
): Promise<WebdavState> {
  await loadWebdav();
  const client = createClient(fetcher, url, username, password);
  for (const href of folderHrefs(url)) await makeFolder(client, href, url);
  return { ready: true, items: {} };
}

/** A record's change time: its own `updatedAt`, or now for records without one. */
function changedAt(data: Outgoing["data"], now: number): number {
  return data && typeof data.updatedAt === "number" ? data.updatedAt : now;
}

const keyOf = (key: WebdavKey) => `${key.kind}|${key.id}`;

type Context = {
  url: string;
  account: string;
  remote: Change;
  done: Set<string>;
  warnings: string[];
};

export class WebdavAdapter implements Adapter {
  readonly files: Files;

  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {
    this.files = new WebdavFiles(fetcher);
  }

  async run({ account, secret, changes, now }: RunInput): Promise<RunOutput> {
    if (!secret) throw new SyncError("Enter the password to sync.", "signedOut");
    await loadWebdav();
    const client = createClient(this.fetcher, account.url, account.username, secret);
    const context: Context = {
      url: account.url,
      account: account.id,
      remote: {},
      done: new Set(),
      warnings: [],
    };
    let state = readState(account.state);
    if (!state.ready) {
      for (const href of folderHrefs(account.url)) await makeFolder(client, href, account.url);
      state = { ...state, ready: true };
    }
    const kinds = new Set<string>(recordKinds());
    const outgoing: WebdavOutgoing[] = changes
      .filter(({ entry }) => kinds.has(entry.kind))
      .map(({ entry, data }) => ({
        kind: entry.kind as RecordKind,
        id: entry.record,
        data: data ?? undefined,
        updatedAt: changedAt(data, now),
      }));
    state = await this.pull(client, state, outgoing, context);
    state = await this.push(client, state, outgoing, context);
    // Kinds with no folder (none today) have nothing to upload.
    for (const { entry } of changes) {
      if (!kinds.has(entry.kind)) context.done.add(entry.id);
    }
    return {
      state,
      remote: context.remote,
      meta: [],
      done: [...context.done],
      warnings: context.warnings,
    };
  }

  private async pull(
    client: Client,
    start: WebdavState,
    outgoing: WebdavOutgoing[],
    context: Context
  ): Promise<WebdavState> {
    const fetched: WebdavFetched[] = [];
    const removed: string[] = [];
    for (const kind of recordKinds()) {
      const href = folderHref(context.url, kind);
      const response = await client.send("PROPFIND", href, { depth: 1, body: etagsBody() });
      const text = await response.text();
      let listing: Multistatus = { responses: [] };
      if (response.status === 404) {
        // The kind's folder is gone: make it again; its files are gone with it.
        await makeFolder(client, href, context.url);
      } else if (response.status !== 207) {
        throw new SyncError(`The WebDAV server answered ${response.status} to PROPFIND.`, "error");
      } else {
        try {
          listing = parseMultistatus(text);
        } catch (error) {
          throw new SyncError(`The WebDAV server sent an unreadable answer: ${error}`, "error");
        }
      }
      const pull = planFolder(start, context.url, kind, listing);
      removed.push(...pull.removed);
      fetched.push(...(await pool(pull.fetch, PARALLEL, (file) => this.get(client, kind, file))));
    }
    const pending = outgoing.map(({ kind, id, data, updatedAt }) => ({
      kind,
      id,
      updatedAt: data ? updatedAt : undefined,
    }));
    const pulled = mergeFiles(start, fetched, removed, pending);
    for (const record of pulled.put) {
      remoteRow(context.remote, record.kind as Kind, record.id, record.data);
    }
    for (const { kind, id } of pulled.deleted) remoteRow(context.remote, kind as Kind, id, null);
    for (const key of pulled.dropped) {
      context.done.add(syncKey(context.account, key.kind as Kind, key.id));
    }
    for (const error of pulled.errors) {
      log("warn", "web.sync.webdav.file.unreadable", { error });
      context.warnings.push(`A file in the WebDAV folder could not be read: ${error}.`);
    }
    return pulled.state;
  }

  private async get(client: Client, kind: RecordKind, href: string): Promise<WebdavFetched> {
    const response = await client.send("GET", href);
    if (response.status === 404) return { kind, href };
    if (!response.ok) {
      throw new SyncError(`The WebDAV server answered ${response.status} to GET.`, "error");
    }
    return {
      kind,
      href,
      etag: response.headers.get("etag") ?? undefined,
      body: await response.text(),
    };
  }

  private async push(
    client: Client,
    start: WebdavState,
    outgoing: WebdavOutgoing[],
    context: Context
  ): Promise<WebdavState> {
    let state = start;
    // A change the pull settled (the server copy was newer) is done: it is not uploaded.
    const changes = outgoing.filter(
      ({ kind, id }) => !context.done.has(syncKey(context.account, kind as Kind, id))
    );
    if (!changes.length) return state;
    const plan = planUploads(state, context.url, changes);
    const done = (key: WebdavKey) =>
      context.done.add(syncKey(context.account, key.kind as Kind, key.id));
    for (const key of plan.unchanged) done(key);
    const local = new Map(changes.map((change) => [keyOf(change), change]));
    for (const request of plan.requests) {
      const response = await this.upload(client, request, context.url);
      if (response.ok || (request.method === "DELETE" && response.status === 404)) {
        state = confirmUpload(state, request, response.headers.get("etag"));
        done(request);
      } else if (response.status === 412 || (response.status === 404 && request.ifMatch)) {
        const change = local.get(keyOf(request));
        if (change) state = await this.conflict(client, state, request, change, context);
        done(request);
      } else {
        context.warnings.push(
          `A ${request.kind} record could not be uploaded (${response.status}).`
        );
      }
    }
    return state;
  }

  /** The server copy changed since the last sync: fetch it and let the later change win. */
  private async conflict(
    client: Client,
    start: WebdavState,
    request: WebdavRequest,
    change: WebdavOutgoing,
    context: Context
  ): Promise<WebdavState> {
    const current = await this.get(client, request.kind, request.href);
    const resolved = resolveUpload(
      start,
      request,
      current.body === undefined ? null : current,
      change
    );
    let state = resolved.state;
    if (resolved.error) {
      context.warnings.push(`A file in the WebDAV folder could not be read: ${resolved.error}.`);
    }
    if (resolved.retry) {
      const again = await this.upload(client, resolved.retry, context.url);
      if (!again.ok) {
        context.warnings.push(`A ${request.kind} record could not be uploaded (${again.status}).`);
        return state;
      }
      state = confirmUpload(state, resolved.retry, again.headers.get("etag"));
    } else if (resolved.put) {
      const { kind, id, data } = resolved.put;
      remoteRow(context.remote, kind as Kind, id, data);
    }
    return state;
  }

  /** Sends a planned request; a folder that went missing is made again once. */
  private async upload(client: Client, request: WebdavRequest, url: string): Promise<Response> {
    const headers: Record<string, string> = {};
    if (request.ifMatch) headers["if-match"] = request.ifMatch;
    if (request.ifNoneMatch) headers["if-none-match"] = "*";
    const send = () =>
      client.send(request.method, request.href, {
        body: request.body,
        type: "application/json",
        headers,
      });
    const response = await send();
    if (response.status !== 409 || request.method !== "PUT") return response;
    await response.text();
    await makeFolder(client, folderHref(url, request.kind), url);
    return send();
  }
}

/** Attachment files in `files/` of the account folder. */
class WebdavFiles implements Files {
  constructor(private readonly fetcher: Fetch) {}

  private client({ account, secret }: FileInput): Client {
    if (!secret) throw new SyncError("Enter the password to sync.", "signedOut");
    return createClient(this.fetcher, account.url, account.username, secret);
  }

  async upload(
    input: FileInput & { attachment: Attachment; bytes: ArrayBuffer }
  ): Promise<boolean> {
    await loadWebdav();
    const client = this.client(input);
    const response = await client.send("PUT", blobHref(input.account.url, input.attachment.id), {
      body: input.bytes,
      type: "application/octet-stream",
    });
    await response.text();
    if (response.ok) return true;
    if (response.status === 413 || response.status === 507) {
      throw new SyncError("The server has no room for this file.", "error");
    }
    throw new SyncError(`The WebDAV server answered ${response.status} to the upload.`, "error");
  }

  async download(input: FileInput & { id: string }): Promise<ArrayBuffer> {
    await loadWebdav();
    const client = this.client(input);
    const response = await client.send("GET", blobHref(input.account.url, input.id));
    if (response.status === 404) {
      throw new SyncError("The server does not have this file yet.", "error");
    }
    if (!response.ok) {
      throw new SyncError(`The WebDAV server answered ${response.status} to GET.`, "error");
    }
    return response.arrayBuffer();
  }
}
